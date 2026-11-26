// A tab's primary actions, pinned under the inspector's scroll area.
//
// Long tabs (Build, Figures, Export, FEM) used to end with their buttons, so
// Generate or Export scrolled away with the settings. The inspector owns one
// slot below the scroller; a tab renders <InspectorFooter> anywhere in its
// tree and the content is portalled there, so it stays visible while the
// settings scroll.

import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const InspectorFooterSlot = createContext<HTMLElement | null>(null);

export function InspectorFooter({ children }: { children: ReactNode }) {
  const slot = useContext(InspectorFooterSlot);
  return slot ? createPortal(children, slot) : null;
}
