import { createStoredChoice } from "@/hooks/useStoredChoice";

export { selectionPosition } from "./position";
export { SelectionCopy } from "./SelectionCopy";

const placement = createStoredChoice<"above" | "below">("pi-web:selection-position",
  raw => raw === "below" ? "below" : "above", "above");
const copy = createStoredChoice<"show" | "hide">("pi-web:selection-copy",
  raw => raw === "hide" ? "hide" : "show", "show");

export function useSelectionActions() {
  return { above: placement.use() === "above", showCopy: copy.use() === "show" };
}
export const setSelectionAbove = (enabled: boolean) => placement.set(enabled ? "above" : "below");
export const setSelectionCopy = (enabled: boolean) => copy.set(enabled ? "show" : "hide");
