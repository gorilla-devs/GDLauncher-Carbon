/** On <html> while a page slides, so the rest of the window stays put (index.html). */
export const PAGE_SLIDE_CLASS = "gdl-page-slide"

const SLIDE_CLASSES = ["slide-right-transition", "slide-left-transition"]

/**
 * Marks a page slide on <html>, which outlives the navigation; index.html
 * names the sliding panel from the marks. The returned function removes them
 * when the transition ends, unless a newer slide has started.
 */
export function createPageSlides(doc: Document) {
  let latest = 0
  const root = doc.documentElement
  return (transitionClass: string | undefined): (() => void) => {
    const mine = ++latest
    // A running slide gives way to this one.
    root.classList.remove(PAGE_SLIDE_CLASS, ...SLIDE_CLASSES)
    if (transitionClass) root.classList.add(PAGE_SLIDE_CLASS, transitionClass)
    return () => {
      if (mine !== latest || !transitionClass) return
      root.classList.remove(PAGE_SLIDE_CLASS, transitionClass)
    }
  }
}
