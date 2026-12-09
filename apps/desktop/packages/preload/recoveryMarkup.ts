/*
 * The fixed parts of the startup error screen: its styles, its icons and the
 * logo. Every rule starts with the screen's root attribute, because the screen
 * is drawn into the app's own document. That document sets a font on every
 * element and makes every element unselectable with a plain cursor, from
 * selectors that outweigh these; so the fonts are set on the elements that
 * hold the text, and the cursor and selection rules are !important.
 */

const S = "[data-recovery-screen]"

export const RECOVERY_STYLE = `
${S} {
  flex: 1;
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  font-family: "Ubuntu", system-ui, sans-serif;
  font-size: 15px;
  font-weight: 400;
  text-align: left;
  color: rgb(var(--lightSlate-50));
  -webkit-font-smoothing: antialiased;
}
${S}:focus {
  outline: none;
}
${S} * {
  box-sizing: border-box;
  margin: 0;
  font-family: "Ubuntu", system-ui, sans-serif;
}
${S} button {
  font: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  text-align: left;
}
${S} button:not(:disabled),
${S} button:not(:disabled) * {
  cursor: pointer !important;
}
${S} button:disabled,
${S} button:disabled * {
  cursor: default !important;
}
${S} .rs-i {
  width: 16px;
  height: 16px;
  stroke: currentColor;
  fill: none;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex-shrink: 0;
}
${S} .rs-left {
  flex: 0 0 47%;
  display: flex;
  flex-direction: column;
  padding: 36px 56px 30px 64px;
  position: relative;
  overflow: hidden;
  background: rgb(var(--darkSlate-800));
}
${S} .rs-left > * {
  position: relative;
}
${S} .rs-left > .rs-wm {
  position: absolute;
  right: -70px;
  bottom: -90px;
  width: 330px;
  height: 377px;
  opacity: 0.05;
  color: rgb(var(--lightSlate-50));
}
${S} .rs-mid {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: safe center;
  overflow-y: auto;
  /* Room for a focus ring, which a scrolling box would otherwise cut off. */
  padding: 4px;
  margin: -4px;
  max-width: 488px;
}
${S} .rs-case {
  display: flex;
  flex-direction: column;
}
${S} .rs-h {
  font-size: 30px;
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: -0.2px;
}
${S} .rs-lead {
  color: rgb(var(--lightSlate-700));
  font-size: 16px;
  line-height: 1.55;
  margin-top: 14px;
}
${S} .rs-primary {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin-top: 30px;
}
${S} .rs-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}
${S} .rs-btn {
  font-weight: 500;
  font-size: 15px;
  color: rgb(var(--gdl-on-primary, var(--lightSlate-50)));
  background: rgb(var(--primary-500));
  border-radius: 8px;
  padding: 13px 22px;
  gap: 10px;
  white-space: nowrap;
  transition: filter 0.15s;
}
${S} .rs-btn:hover:not(:disabled) {
  filter: brightness(0.88);
}
${S} .rs-btn.rs-danger {
  background: rgb(var(--red-500));
  color: rgb(var(--lightSlate-50));
}
${S} .rs-btn.rs-ghost {
  background: transparent;
  color: rgb(var(--lightSlate-300));
  box-shadow: inset 0 0 0 1px rgb(var(--darkSlate-500));
}
${S} .rs-btn.rs-ghost:hover:not(:disabled) {
  filter: none;
  color: rgb(var(--lightSlate-50));
  box-shadow: inset 0 0 0 1px rgb(var(--darkSlate-300));
}
${S} .rs-note {
  color: rgb(var(--lightSlate-800));
  font-size: 13px;
  line-height: 1.5;
  margin-top: 12px;
}
${S} .rs-status {
  color: rgb(var(--lightSlate-700));
  font-size: 14px;
  line-height: 1.5;
  margin-top: 16px;
  overflow-wrap: anywhere;
}
${S} .rs-progress {
  width: 260px;
  max-width: 100%;
  height: 4px;
  border-radius: 3px;
  margin-top: 18px;
  overflow: hidden;
  background: rgb(var(--darkSlate-600));
}
${S} .rs-bar {
  width: 0%;
  height: 100%;
  border-radius: 3px;
  background: rgb(var(--primary-500));
  transition: width 0.3s ease;
}
${S} .rs-error {
  color: rgb(var(--red-400));
  font-size: 14px;
  line-height: 1.5;
  margin-top: 12px;
  max-height: 9em;
  overflow-y: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
/* Empty alerts stay in the tree, so a screen reader hears text added later. */
${S} .rs-status:empty,
${S} .rs-error:empty {
  margin-top: 0;
}
${S} .rs-links {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 26px;
  margin-top: 34px;
  padding-top: 22px;
  border-top: 1px solid rgb(var(--darkSlate-600));
  color: rgb(var(--lightSlate-700));
  font-size: 14px;
}
${S} .rs-link:hover:not(:disabled),
${S} .rs-iconbtn:hover:not(:disabled) {
  color: rgb(var(--lightSlate-50));
}
${S} .rs-link[data-state="ready"] {
  color: rgb(var(--green-400));
}
${S} .rs-ver {
  color: rgb(var(--lightSlate-800));
  font-size: 12px;
}
${S} .rs-right {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 30px 36px 26px;
  background: rgb(var(--darkSlate-900));
}
${S} .rs-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: rgb(var(--lightSlate-500));
  font-size: 13px;
  font-weight: 500;
  margin-bottom: 18px;
}
${S} .rs-iconbtn {
  gap: 7px;
  color: rgb(var(--lightSlate-700));
  font-size: 13px;
  font-weight: 400;
  flex-shrink: 0;
}
${S} .rs-log {
  flex: 1;
  min-height: 0;
  overflow: auto;
  font-size: 13px;
  line-height: 1.6;
  color: rgb(var(--lightSlate-900));
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
${S} .rs-log,
${S} .rs-log *,
${S} .rs-path > span {
  font-family: "Ubuntu Mono", monospace;
  user-select: text !important;
  cursor: text !important;
}
${S} .rs-log .rs-err {
  color: rgb(var(--red-400));
}
${S} .rs-path {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid rgb(var(--darkSlate-700));
  color: rgb(var(--lightSlate-800));
  font-size: 12.5px;
}
${S} .rs-path > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 1000px) {
  ${S} .rs-left {
    padding: 30px 36px 24px 40px;
  }
  ${S} .rs-right {
    padding: 26px 28px 22px;
  }
  ${S} .rs-h {
    font-size: 26px;
  }
  ${S} .rs-btn {
    white-space: normal;
  }
}
`

const icon = (paths: string) =>
  `<svg class="rs-i" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`

export const ICONS = {
  restart: icon('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
  update: icon(
    '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>'
  ),
  help: icon('<path d="M4 5h16v11H9l-5 4z"/>'),
  trash: icon(
    '<path d="M5 7h14"/><path d="M10 7V4h4v3"/><path d="M7 7l1 13h8l1-13"/>'
  ),
  copy: icon(
    '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>'
  ),
  folder: icon(
    '<path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>'
  ),
  restore: icon(
    '<path d="M4 12a8 8 0 1 0 2.3-5.7"/><path d="M4 4v5h5"/><path d="M12 8v4l3 2"/>'
  )
}

export type IconName = keyof typeof ICONS

const HEXAGON =
  "M56 20.6428C56 17.7718 54.4616 15.121 51.9688 13.6967L31.9664 2.2679C29.5069 0.862595 26.4876 0.862721 24.0282 2.26823L4.03059 13.6966C1.53816 15.121 0 17.7716 0 20.6424V43.3576C0 46.2284 1.53816 48.879 4.03059 50.3034L24.0282 61.7318C26.4876 63.1373 29.5069 63.1374 31.9664 61.7321L51.9688 50.3033C54.4616 48.879 56 46.2282 56 43.3572V20.6428Z"
const FACE =
  "M27.9963 47.649C32.7668 47.649 36.6351 43.8202 36.6351 39.0985V37.647C36.6351 37.521 36.7126 37.4114 36.8288 37.3676C38.1681 36.8363 46.0764 33.3471 45.036 25.6292C43.9125 17.3142 33.4752 18.6179 28.2122 23.586C28.0904 23.7011 27.9078 23.7011 27.7916 23.586C22.5286 18.6179 12.0912 17.3142 10.9678 25.6292C9.92184 33.3471 17.8301 36.8363 19.1749 37.3676C19.2911 37.4114 19.3686 37.5265 19.3686 37.647V39.0985C19.3631 43.8257 23.2259 47.649 27.9963 47.649Z"
const FEATURES =
  "M24.304 31.1724C24.3317 31.4682 23.9609 31.6271 23.7672 31.4025C23.1363 30.674 21.9299 29.6387 19.9044 29.08C16.5839 28.1707 20.1036 26.2317 21.465 26.8616C22.6936 27.4367 24.0494 28.2365 24.304 31.1724Z M31.6977 31.1726C31.6701 31.4684 32.0409 31.6273 32.2346 31.4027C32.8654 30.6742 34.0719 29.6389 36.0974 29.0802C39.4179 28.1709 35.8982 26.2318 34.5368 26.8618C33.3082 27.4369 31.9523 28.2366 31.6977 31.1726Z M29.9536 35.5269C30.4074 36.5183 31.1323 38.5012 30.5014 39.9034C30.4129 40.1006 30.1417 40.1335 29.9978 39.9746C29.4776 39.394 28.5534 37.9425 29.3836 35.5597C29.4776 35.2968 29.8429 35.2804 29.9536 35.5269Z M26.0455 35.5269C25.5917 36.5183 24.8668 38.5012 25.4977 39.9035C25.5862 40.1007 25.8574 40.1335 26.0013 39.9747C26.5215 39.394 27.4457 37.9425 26.6156 35.5597C26.527 35.2968 26.1618 35.2804 26.0455 35.5269Z"

/** The logo mark at the top of the left pane, in the brand's own colours. */
export const LOGO_MARK = `<svg width="34" height="39" viewBox="0 0 56 64" aria-hidden="true"><path d="${HEXAGON}" fill="#2B6CB0"/><path d="${FACE}" fill="white"/><path d="${FEATURES}" fill="#2B6CB0"/></svg>`

/** The large outline behind the left pane's content. */
export const LOGO_OUTLINE = `<svg class="rs-wm" viewBox="0 0 56 64" aria-hidden="true"><path d="${HEXAGON} ${FACE}" fill="currentColor" fill-rule="evenodd"/></svg>`
