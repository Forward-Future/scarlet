/** Whether a control may move at all: never with motion reduced, nor where the page can't animate. */
export const canMove = () => typeof Element.prototype.animate === "function"
  && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
