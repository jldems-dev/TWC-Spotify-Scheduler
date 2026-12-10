import { createElement, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export function DashboardStatusUnit({ label, icon: Icon, fill, iconFill, children }: {
  label: string; icon: LucideIcon; fill?: string; iconFill?: string; children: ReactNode;
}) {
  return createElement("div", { className: "status-unit" },
    createElement("label", null, label),
    createElement("div", { className: "status-line" },
      createElement("span", { className: "round-icon", style: fill ? { backgroundColor: fill } : undefined },
        createElement(Icon, { fill: iconFill ?? "none", "aria-hidden": true })),
      createElement("div", null, children),
    ),
  );
}

export function DashboardPlaylistCard({ icon: Icon, label, title, detail, onClick, titleId, detailId, action }: {
  icon: LucideIcon; label: string; title: ReactNode; detail: ReactNode; onClick?: () => void; titleId?: string; detailId?: string; action?: ReactNode;
}) {
  return createElement(onClick ? "button" : "section", { className: "info-card", onClick },
    createElement("span", { className: "square-icon" }, createElement(Icon, { size: 30, "aria-hidden": true })),
    createElement("div", null, createElement("label", null, label), createElement("b", { id: titleId }, title), createElement("span", { id: detailId }, detail)),
    action,
  );
}
