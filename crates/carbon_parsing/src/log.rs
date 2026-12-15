use quick_xml::events::{BytesStart, Event};
use quick_xml::reader::Reader;
use thiserror::Error;

/// Represents a parsed log4j message.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct LogEntry {
    /// The name of the logger.
    pub logger: String,
    /// The log level of the entry.
    pub level: LogEntryLevel,
    /// The time the event was logged.
    pub timestamp: u64,
    /// The name of the thread.
    pub thread_name: String,
    /// The log message.
    pub message: String,
    /// The exception logged with the message (`<log4j:Throwable>`): its type,
    /// message and stack trace.
    pub throwable: Option<String>,
}

impl LogEntry {
    /// The message with the event's exception under it, as the game's own log
    /// file prints them. log4j puts a logged exception's stack trace in a
    /// `<log4j:Throwable>` element next to the message.
    pub fn message_with_throwable(&self) -> String {
        let throwable = self.throwable.as_deref().unwrap_or_default().trim_end();
        if throwable.is_empty() {
            return self.message.clone();
        }

        let message = self.message.trim_end_matches(['\r', '\n']);
        if message.is_empty() {
            return throwable.to_owned();
        }
        format!("{message}\n{throwable}")
    }
}

/// The log level of the log entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LogEntryLevel {
    /// `TRACE` log level.
    Trace,
    /// `DEBUG` log level.
    Debug,
    /// `INFO` log level.
    Info,
    /// `WARN` log level.
    Warn,
    /// `ERROR` log level.
    Error,
    /// `FATAL` log level.
    Fatal,
    /// `UNKNOWN` log level.
    Unknown,
}

#[derive(Error, Debug)]
pub enum ParserError {
    #[error("XML parsing error: {0}")]
    XmlError(#[from] quick_xml::Error),
    #[error("Invalid timestamp: {0}")]
    TimestampError(#[from] std::num::ParseIntError),
    #[error("Missing required attribute: {0}")]
    MissingAttribute(String),
    #[error("Invalid log level: {0}")]
    InvalidLogLevel(String),
    #[error("UTF-8 decoding error: {0}")]
    Utf8Error(#[from] std::string::FromUtf8Error),
    #[error("Attribute error: {0}")]
    AttrError(#[from] quick_xml::events::attributes::AttrError),
    #[error("event ended before its structure completed")]
    UnexpectedEventEnd,
}

#[derive(Debug, PartialEq)]
pub enum ParsedItem {
    LogEntry(LogEntry),
    PlainText(String),
    Partial(Vec<u8>),
}

pub struct LogParser {
    buffer: Vec<u8>,
    /// How much of the front of `buffer` is already resolved. Advancing this
    /// instead of removing bytes keeps a log fed in one piece from costing time
    /// that grows with the square of its size.
    consumed: usize,
}

impl LogParser {
    /// Creates a new LogParser instance.
    pub fn new() -> Self {
        Self {
            buffer: Vec::new(),
            consumed: 0,
        }
    }

    fn pending(&self) -> &[u8] {
        &self.buffer[self.consumed..]
    }

    fn consume(&mut self, length: usize) {
        self.consumed += length;
        if self.consumed == self.buffer.len() {
            self.buffer.clear();
            self.consumed = 0;
        }
    }

    /// Bytes buffered and not yet resolved into a [`ParsedItem`].
    ///
    /// Complete bad events and invalid plain text leave the buffer before an error
    /// is returned; partial XML or UTF-8 stays and is reported as `Partial`.
    pub fn buffered_len(&self) -> usize {
        self.pending().len()
    }

    /// Feeds new data into the parser.
    pub fn feed(&mut self, data: &[u8]) {
        // Resolved bytes are removed only here, once per piece of data.
        if self.consumed > 0 {
            self.buffer.drain(..self.consumed);
            self.consumed = 0;
        }
        self.buffer.extend_from_slice(data);
    }

    /// Parses a log level string into the LogEntryLevel enum.
    fn parse_log_level(level: &str) -> LogEntryLevel {
        match level.trim().to_uppercase().as_str() {
            "TRACE" => LogEntryLevel::Trace,
            "DEBUG" => LogEntryLevel::Debug,
            "INFO" => LogEntryLevel::Info,
            "WARN" => LogEntryLevel::Warn,
            "ERROR" => LogEntryLevel::Error,
            "FATAL" => LogEntryLevel::Fatal,
            _ => LogEntryLevel::Unknown,
        }
    }

    /// Parses XML attributes into a LogEntry struct.
    fn parse_attributes(element: &BytesStart) -> Result<LogEntry, ParserError> {
        let mut entry = LogEntry {
            logger: String::new(),
            level: LogEntryLevel::Info,
            timestamp: 0,
            thread_name: String::new(),
            message: String::new(),
            throwable: None,
        };

        for attr in element.attributes() {
            let attr = attr?;
            let key = attr.key.into_inner();
            let value = attr
                .normalized_value(quick_xml::XmlVersion::Implicit1_0)?
                .into_owned();

            match key {
                "logger" => {
                    entry.logger = value.trim().to_string();
                    if entry.logger.is_empty() {
                        return Err(ParserError::MissingAttribute("logger".to_string()));
                    }
                }
                "timestamp" => {
                    if value.trim().is_empty() {
                        return Err(ParserError::MissingAttribute("timestamp".to_string()));
                    }
                    entry.timestamp = value.trim().parse()?
                }
                "level" => entry.level = Self::parse_log_level(&value),
                "thread" => entry.thread_name = value.trim().to_string(),
                _ => {}
            }
        }

        if entry.logger.is_empty() {
            return Err(ParserError::MissingAttribute("logger".to_string()));
        }

        Ok(entry)
    }

    /// Parses one `<log4j:Event>` element out of `data`, which the tag-balance
    /// scan in `parse_next` has confirmed spans one complete element. Returns the
    /// entry or the error that makes the event unparseable.
    ///
    /// Callers advance the buffer past `data` either way: the same bytes would
    /// give the same error on every later call.
    fn parse_complete_event(data: &[u8], original: &[u8]) -> Result<LogEntry, ParserError> {
        let mut reader = Reader::from_reader(data);
        reader.config_mut().check_end_names = false;
        reader.config_mut().trim_text(false);

        let start = match reader.read_event() {
            Ok(Event::Start(start)) if start.name().as_ref() == "log4j:Event" => start,
            // The caller's tag-balance scan already found a `<log4j:Event>`
            // start tag at the front of `data`.
            _ => return Err(ParserError::UnexpectedEventEnd),
        };

        let mut entry = Self::parse_attributes(&start)?;
        let mut message = None;
        let mut throwable: Option<Vec<u8>> = None;
        let mut depth = 1;

        loop {
            match reader.read_event() {
                Ok(Event::Start(ref e)) => match e.name().as_ref() {
                    "log4j:Message" => {
                        let text = Self::read_element_text(&mut reader, original, "log4j:Message")?;
                        message = Some(String::from_utf8(text)?);
                    }
                    "log4j:Throwable" => {
                        throwable
                            .get_or_insert_with(Vec::new)
                            .extend(Self::read_element_text(
                                &mut reader,
                                original,
                                "log4j:Throwable",
                            )?);
                    }
                    _ => depth += 1,
                },
                Ok(Event::End(ref e)) => {
                    depth -= 1;
                    if depth == 0 && e.name().as_ref() == "log4j:Event" {
                        let Some(message) = message else {
                            return Err(ParserError::MissingAttribute("message".to_string()));
                        };
                        entry.message = message;
                        // A trace that is not valid UTF-8 keeps its bad bytes
                        // replaced rather than losing the whole event.
                        entry.throwable =
                            throwable.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
                        return Ok(entry);
                    }
                }
                Ok(Event::Eof) => return Err(ParserError::UnexpectedEventEnd),
                Err(e) => return Err(e.into()),
                _ => {}
            }
        }
    }

    /// Reads the text of the element whose start tag was just read, up to and
    /// including its end tag. Its text can come in several pieces: log4j
    /// splits a CDATA section wherever the text itself holds `]]>`.
    fn read_element_text(
        reader: &mut Reader<&[u8]>,
        original: &[u8],
        name: &str,
    ) -> Result<Vec<u8>, ParserError> {
        let mut text = Vec::new();

        loop {
            match reader.read_event() {
                Ok(Event::GeneralRef(reference)) => {
                    // Preserve the original spelling, as for plain log message text.
                    text.push(b'&');
                    text.extend_from_slice(reference.as_bytes());
                    text.push(b';');
                }
                // Read the original bytes so malformed message text is rejected
                // while malformed stack traces still get replacement characters.
                Ok(Event::Text(e)) => {
                    let end = reader.buffer_position() as usize;
                    text.extend_from_slice(&original[end - e.len()..end]);
                }
                Ok(Event::CData(e)) => {
                    let end = reader.buffer_position() as usize - "]]>".len();
                    text.extend_from_slice(&original[end - e.len()..end]);
                }
                Ok(Event::End(ref e)) if e.name().as_ref() == name => return Ok(text),
                Ok(Event::Eof) => return Err(ParserError::UnexpectedEventEnd),
                Err(e) => return Err(e.into()),
                _ => {}
            }
        }
    }

    /// Attempts to parse the next item from the buffer.
    ///
    /// Complete malformed events and invalid plain text are consumed; incomplete
    /// event syntax and a split trailing UTF-8 code point stay buffered.
    pub fn parse_next(&mut self) -> Result<Option<ParsedItem>, ParserError> {
        if self.pending().is_empty() {
            return Ok(None);
        }

        // Skip pure whitespace at the start
        if self.pending().iter().all(|&c| c.is_ascii_whitespace()) {
            self.consume(self.pending().len());
            return Ok(None);
        }

        // Keep whitespace in plain text, but skip it before an XML event.
        let trimmed = self.pending().trim_ascii_start();
        if trimmed.starts_with(b"<") && trimmed.len() < self.pending().len() {
            self.consume(self.pending().len() - trimmed.len());
        }

        // quick-xml validates UTF-8 before emitting events. If a custom
        // layout contains broken bytes, retry only the structural scan with
        // one placeholder per byte to keep offsets into the input unchanged.
        let pending = self.pending();
        let mut repaired;
        let mut xml = pending;
        let boundary = match event_boundary(xml) {
            Err(quick_xml::Error::Encoding(_)) if is_potential_log4j_start(pending) => {
                repaired = Vec::with_capacity(pending.len());
                for chunk in pending.utf8_chunks() {
                    repaired.extend_from_slice(chunk.valid().as_bytes());
                    repaired.extend(std::iter::repeat_n(b'_', chunk.invalid().len()));
                }
                xml = &repaired;
                event_boundary(xml)
            }
            result => result,
        };

        if let Ok(Some(event_len)) = boundary {
            let result = Self::parse_complete_event(&xml[..event_len], &pending[..event_len]);

            // The event's bytes are consumed even when it failed to parse.
            self.consume(event_len);
            if self.pending().iter().all(|&c| c.is_ascii_whitespace()) {
                self.consume(self.pending().len());
            }

            result.map(|entry| Some(ParsedItem::LogEntry(entry)))
        } else {
            // Check if what we have could be a start of a log4j event
            let pending = self.pending();
            if is_potential_log4j_start(pending) {
                return Ok(Some(ParsedItem::Partial(pending.to_vec())));
            }

            // Look for the next potential log4j start
            let mut start = 0;
            while start < pending.len() {
                if let Some(pos) = pending[start..].iter().position(|&c| c == b'<') {
                    let slice_start = start + pos;
                    let slice = &pending[slice_start..];

                    if is_potential_log4j_start(slice) {
                        if slice_start > 0 {
                            return self.take_plaintext(slice_start, false);
                        }
                        return Ok(Some(ParsedItem::Partial(pending.to_vec())));
                    }
                    start = slice_start + 1;
                } else {
                    break;
                }
            }

            self.take_plaintext(pending.len(), true)
        }
    }

    // Keeps a possibly split trailing UTF-8 code point. Malformed plain text is
    // consumed up to, never including, the next event start.
    fn take_plaintext(
        &mut self,
        length: usize,
        may_be_partial: bool,
    ) -> Result<Option<ParsedItem>, ParserError> {
        match String::from_utf8(self.pending()[..length].to_vec()) {
            Ok(text) => {
                self.consume(length);
                if text.chars().all(|c| c.is_ascii_whitespace()) {
                    self.parse_next()
                } else {
                    Ok(Some(ParsedItem::PlainText(text)))
                }
            }
            Err(error) if may_be_partial && error.utf8_error().error_len().is_none() => {
                let valid = error.utf8_error().valid_up_to();
                if valid > 0 {
                    self.take_plaintext(valid, false)
                } else {
                    Ok(Some(ParsedItem::Partial(self.pending().to_vec())))
                }
            }
            Err(error) => {
                self.consume(length);
                Err(error.into())
            }
        }
    }

    /// Parses all available complete items from the buffer.
    pub fn parse_available(&mut self) -> Result<Vec<ParsedItem>, ParserError> {
        let mut items = Vec::new();
        while let Some(item) = self.parse_next()? {
            match item {
                ParsedItem::Partial(_) => break,
                item => items.push(item),
            }
        }
        Ok(items)
    }
}

/// Count tags before parsing so even a malformed complete event is
/// consumed. A split element stays in the buffer until its closing tag.
fn event_boundary(input: &[u8]) -> Result<Option<usize>, quick_xml::Error> {
    let mut reader = Reader::from_reader(input);
    reader.config_mut().check_end_names = false;
    if !matches!(reader.read_event()?, Event::Start(e) if e.name().as_ref() == "log4j:Event") {
        return Ok(None);
    }
    let mut depth = 1;
    while depth > 0 {
        match reader.read_event()? {
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            Event::Eof => return Ok(None),
            _ => {}
        }
    }
    Ok(Some(reader.buffer_position() as usize))
}

/// Helper function to check if a buffer could be the start of a log4j event
///
///
/// True for the start tag in any letter case, and for a shorter buffer that
/// is the beginning of one. Only the tag's length is read, since this runs at
/// every `<` of plain text.
fn is_potential_log4j_start(buffer: &[u8]) -> bool {
    let target = b"<log4j:Event";
    if buffer.is_empty() || buffer[0] != b'<' {
        return false;
    }

    let compared = buffer.len().min(target.len());
    buffer[..compared].eq_ignore_ascii_case(&target[..compared])
}

#[cfg(test)]
mod tests {
    use super::*;
    const EVENT: &[u8] = br#"<log4j:Event logger="test" timestamp="1" level="INFO" thread="main"><log4j:Message><![CDATA[A & B]]></log4j:Message></log4j:Event>"#;
    #[test]
    fn literal_ampersand_then_event() {
        let mut p = LogParser::new();
        for text in ["A & B\n", "ordinary\n", "&amp;\n"] {
            p.feed(text.as_bytes());
            assert_eq!(
                p.parse_next().unwrap(),
                Some(ParsedItem::PlainText(text.into()))
            );
        }
        p.feed(EVENT);
        assert!(
            matches!(p.parse_next().unwrap(), Some(ParsedItem::LogEntry(e)) if e.message == "A & B")
        );
        assert_eq!(p.buffered_len(), 0);
    }
    #[test]
    fn malformed_message_is_consumed_without_losing_the_next_event() {
        let mut parser = LogParser::new();
        let mut invalid = EVENT.to_vec();
        let at = invalid.windows(5).position(|w| w == b"A & B").unwrap();
        invalid[at] = 0xff;
        parser.feed(&invalid);
        parser.feed(EVENT);
        assert!(matches!(
            parser.parse_next(),
            Err(ParserError::Utf8Error(_))
        ));
        assert_eq!(parser.buffered_len(), EVENT.len());
        assert!(matches!(
            parser.parse_next(),
            Ok(Some(ParsedItem::LogEntry(_)))
        ));
    }

    #[test]
    fn a_split_multibyte_message_waits_for_the_rest_of_the_event() {
        let mut parser = LogParser::new();
        parser.feed(b"<log4j:Event logger='x'><log4j:Message>ab\xe2");
        assert!(matches!(
            parser.parse_next(),
            Ok(Some(ParsedItem::Partial(_)))
        ));
        parser.feed(b"\x82\xac&amp;z</log4j:Message></log4j:Event>");
        let Some(ParsedItem::LogEntry(entry)) = parser.parse_next().unwrap() else {
            panic!("expected a complete event");
        };
        assert_eq!(entry.message, "ab€&amp;z");
    }

    #[test]
    fn partial_utf8_and_invalid_prefix() {
        let mut p = LogParser::new();
        p.feed(&[0xe2, 0x82]);
        assert!(matches!(
            p.parse_next().unwrap(),
            Some(ParsedItem::Partial(_))
        ));
        p.feed(&[0xac]);
        assert_eq!(
            p.parse_next().unwrap(),
            Some(ParsedItem::PlainText("€".into()))
        );
        p.feed(&[0xff, b'\n']);
        p.feed(EVENT);
        assert!(p.parse_next().is_err());
        assert!(matches!(
            p.parse_next().unwrap(),
            Some(ParsedItem::LogEntry(_))
        ));
    }
}

#[cfg(test)]
mod throwable_tests {
    use super::*;

    fn parse(event: &str) -> LogEntry {
        let mut parser = LogParser::new();
        parser.feed(event.as_bytes());
        match parser.parse_next().unwrap() {
            Some(ParsedItem::LogEntry(entry)) => {
                assert_eq!(parser.buffered_len(), 0);
                entry
            }
            other => panic!("expected a log entry, got {other:?}"),
        }
    }

    fn event(children: &str) -> String {
        format!(
            r#"<log4j:Event logger="test" timestamp="1" level="ERROR" thread="main">{children}</log4j:Event>"#
        )
    }

    #[test]
    fn the_stack_trace_follows_the_message() {
        let entry = parse(&event(
            "\n  <log4j:Message><![CDATA[Failed to load mod]]></log4j:Message>\n  \
             <log4j:Throwable><![CDATA[java.lang.IllegalStateException: boom\n\
             \tat a.B.c(B.java:1)\n\tat a.D.e(D.java:2)\n]]></log4j:Throwable>\n",
        ));

        assert_eq!(entry.message, "Failed to load mod");
        assert_eq!(
            entry.message_with_throwable(),
            "Failed to load mod\njava.lang.IllegalStateException: boom\n\tat a.B.c(B.java:1)\n\tat a.D.e(D.java:2)"
        );
    }

    #[test]
    fn an_event_without_an_exception_keeps_its_message_as_it_is() {
        let entry = parse(&event(
            "<log4j:Message><![CDATA[two lines\n]]></log4j:Message>",
        ));
        assert_eq!(entry.throwable, None);
        assert_eq!(entry.message_with_throwable(), "two lines\n");

        let entry = parse(&event(
            "<log4j:Message><![CDATA[plain]]></log4j:Message><log4j:Throwable><![CDATA[\n]]></log4j:Throwable>",
        ));
        assert_eq!(entry.message_with_throwable(), "plain");
    }

    #[test]
    fn the_trace_is_read_wherever_it_stands_in_the_event() {
        let entry = parse(&event(
            "<log4j:Throwable><![CDATA[java.lang.Error: first]]></log4j:Throwable>\
             <log4j:Message><![CDATA[message]]></log4j:Message>",
        ));
        assert_eq!(
            entry.message_with_throwable(),
            "message\njava.lang.Error: first"
        );
    }

    #[test]
    fn a_trace_split_over_several_cdata_sections_is_joined() {
        // How log4j writes a text that holds "]]>" itself.
        let entry = parse(&event(
            "<log4j:Message><![CDATA[message]]></log4j:Message>\
             <log4j:Throwable><![CDATA[java.lang.Error: a]]]]><![CDATA[>b\n\tat x.Y.z(Y.java:3)]]></log4j:Throwable>",
        ));
        assert_eq!(
            entry.message_with_throwable(),
            "message\njava.lang.Error: a]]>b\n\tat x.Y.z(Y.java:3)"
        );
    }

    #[test]
    fn an_exception_logged_without_a_message_is_shown_alone() {
        let entry = parse(&event(
            "<log4j:Message><![CDATA[]]></log4j:Message>\
             <log4j:Throwable><![CDATA[java.lang.Error: alone]]></log4j:Throwable>",
        ));
        assert_eq!(entry.message_with_throwable(), "java.lang.Error: alone");
    }

    #[test]
    fn a_trace_with_broken_text_does_not_cost_the_event() {
        let mut bytes = event("<log4j:Message><![CDATA[message]]></log4j:Message><log4j:Throwable><![CDATA[bad X trace]]></log4j:Throwable>").into_bytes();
        let at = bytes.iter().position(|&b| b == b'X').unwrap();
        bytes[at] = 0xff;

        let mut parser = LogParser::new();
        parser.feed(&bytes);
        let Some(ParsedItem::LogEntry(entry)) = parser.parse_next().unwrap() else {
            panic!("expected a log entry");
        };
        assert_eq!(
            entry.message_with_throwable(),
            "message\nbad \u{fffd} trace"
        );
    }

    #[test]
    fn an_event_without_a_message_is_still_refused() {
        let mut parser = LogParser::new();
        parser.feed(
            event("<log4j:Throwable><![CDATA[java.lang.Error: x]]></log4j:Throwable>").as_bytes(),
        );
        assert!(parser.parse_next().is_err());
        assert_eq!(parser.buffered_len(), 0);
    }

    #[test]
    fn every_trace_of_the_sample_log_reaches_its_entry() {
        let sample = include_bytes!("../fixtures/log_example.log");
        let traces = sample
            .windows(b"<log4j:Throwable>".len())
            .filter(|window| window == b"<log4j:Throwable>")
            .count();
        assert_eq!(traces, 9);

        let mut parser = LogParser::new();
        parser.feed(sample);
        let with_trace = parser
            .parse_available()
            .unwrap()
            .into_iter()
            .filter(|item| {
                matches!(item, ParsedItem::LogEntry(entry) if entry.message_with_throwable().contains("\n\tat "))
            })
            .count();
        assert_eq!(with_trace, traces);
    }
}

#[cfg(test)]
mod read_position_tests {
    use super::*;
    use std::time::{Duration, Instant};

    const SAMPLE: &[u8] = include_bytes!("../fixtures/log_example.log");
    const EVENT: &[u8] = br#"<log4j:Event logger="test" timestamp="1" level="INFO" thread="main"><log4j:Message><![CDATA[hello]]></log4j:Message></log4j:Event>"#;

    /// Everything the parser resolves from `pieces`, driven as the launcher
    /// drives it. Adjoining plain text is joined and its whitespace dropped,
    /// since where a read stops decides where plain text is cut.
    fn resolved<'a>(pieces: impl IntoIterator<Item = &'a [u8]>) -> Vec<ParsedItem> {
        let mut parser = LogParser::new();
        let mut items: Vec<ParsedItem> = Vec::new();
        for piece in pieces {
            parser.feed(piece);
            loop {
                let item = parser
                    .parse_next()
                    .expect("the sample log has no broken part");
                match item {
                    None | Some(ParsedItem::Partial(_)) => break,
                    Some(ParsedItem::PlainText(text)) => {
                        let text: String = text.split_ascii_whitespace().collect();
                        match items.last_mut() {
                            Some(ParsedItem::PlainText(last)) => last.push_str(&text),
                            _ => items.push(ParsedItem::PlainText(text)),
                        }
                    }
                    Some(entry) => items.push(entry),
                }
            }
        }
        assert_eq!(parser.buffered_len(), 0);
        items
    }

    fn entries(items: &[ParsedItem]) -> usize {
        items
            .iter()
            .filter(|item| matches!(item, ParsedItem::LogEntry(_)))
            .count()
    }

    #[test]
    fn the_sample_log_resolves_the_same_whatever_the_size_of_its_pieces() {
        let whole = resolved([SAMPLE]);
        assert_eq!(entries(&whole), 3196);
        assert!(whole.len() > entries(&whole), "the sample has plain text");

        for size in [13, 4096, 65_536, 1_000_003] {
            assert!(
                resolved(SAMPLE.chunks(size)) == whole,
                "pieces of {size} bytes resolve differently from the whole log"
            );
        }
    }

    #[test]
    fn resolving_an_item_leaves_the_rest_of_the_buffer_where_it_is() {
        let mut log = Vec::new();
        for _ in 0..100 {
            log.extend_from_slice(EVENT);
            log.push(b'\n');
        }

        let mut parser = LogParser::new();
        parser.feed(&log);
        let mut left = parser.buffered_len();
        for resolved in 1..=100 {
            assert!(matches!(
                parser.parse_next().unwrap(),
                Some(ParsedItem::LogEntry(_))
            ));
            assert!(parser.buffered_len() < left);
            left = parser.buffered_len();
            if resolved < 100 {
                assert_eq!(parser.buffer.len(), log.len(), "after {resolved} items");
            }
        }

        // With nothing left to resolve, nothing is held.
        assert_eq!(parser.buffered_len(), 0);
        assert!(parser.buffer.is_empty());
        assert_eq!(parser.parse_next().unwrap(), None);
    }

    /// Every read of a running game's output ends inside an event: resolved
    /// bytes must still leave the buffer although it never empties.
    #[test]
    fn the_buffer_does_not_grow_while_every_read_ends_inside_an_event() {
        let (head, tail) = EVENT.split_at(20);
        let mut parser = LogParser::new();
        parser.feed(head);
        assert!(matches!(
            parser.parse_next().unwrap(),
            Some(ParsedItem::Partial(_))
        ));

        for _ in 0..1000 {
            let mut read = tail.to_vec();
            read.extend_from_slice(b"\n");
            read.extend_from_slice(head);
            parser.feed(&read);

            assert!(matches!(
                parser.parse_next().unwrap(),
                Some(ParsedItem::LogEntry(_))
            ));
            assert_eq!(
                parser.parse_next().unwrap(),
                Some(ParsedItem::Partial(head.to_vec()))
            );
            assert_eq!(parser.buffered_len(), head.len());
            // One read and the start left over from the read before it.
            assert_eq!(parser.buffer.len(), head.len() + read.len());
        }
    }

    #[test]
    fn an_event_start_is_known_in_any_case_and_when_cut_short() {
        for start in [
            "<log4j:Event",
            "<log4j:Event logger=\"a\">",
            "<LOG4J:EVENT>",
            "<Log4J:event and a long tail",
            "<",
            "<l",
            "<LOG4j:Ev",
        ] {
            assert!(is_potential_log4j_start(start.as_bytes()), "{start}");
        }
        for other in [
            "",
            "log4j:Event",
            " <log4j:Event",
            "<init>",
            "<log4j:Message>",
            "<log4j-Event>",
            "<lo>",
            "<log4j:Even>",
        ] {
            assert!(!is_potential_log4j_start(other.as_bytes()), "{other}");
        }
    }

    fn resolve_whole(log: &[u8]) -> (usize, Duration) {
        let started = Instant::now();
        let mut parser = LogParser::new();
        parser.feed(log);
        let mut items = 0;
        while let Ok(Some(item)) = parser.parse_next() {
            if matches!(item, ParsedItem::Partial(_)) {
                break;
            }
            items += 1;
        }
        (items, started.elapsed())
    }

    /// A past session's log is fed in one piece. The time must grow with its
    /// size, not with its square.
    #[test]
    fn a_log_fed_in_one_piece_is_resolved_in_time_in_proportion_to_its_size() {
        let generous = Duration::from_secs(30);

        let events = SAMPLE.repeat(16);
        let (items, took) = resolve_whole(&events);
        assert!(items >= 16 * 3196);
        assert!(took < generous, "38 MB of events took {took:?}");

        let plain_text = b"\tat a.B.<init>(B.java:1)\n".repeat(160_000);
        let (items, took) = resolve_whole(&plain_text);
        assert_eq!(items, 1);
        assert!(took < generous, "4 MB of plain text took {took:?}");
    }
}
