import { useEffect, useRef, useState } from "react";

export type ReleaseNotesView = {
  installedVersion: string;
  automatic: boolean;
  unavailable: boolean;
  releases: { version: string; date: string; sections: { title: string; lines: { text: string; bullet: boolean }[] }[] }[];
};

export function ReleaseNotes({ requested }: { requested: number }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [notes, setNotes] = useState<ReleaseNotesView | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState("");
  const [acknowledge, setAcknowledge] = useState(false);

  useEffect(() => {
    let active = true;
    if (requested) {
      setLoading(true);
      setOpen(true);
    }
    void window.twc.releaseNotes().then(data => {
      if (!active) return;
      setNotes(data);
      setSelected(data?.installedVersion ?? "");
      if (data?.automatic) {
        setOpen(true);
        setAcknowledge(true);
      }
    }).catch(() => {}).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [requested]);

  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
  }, [open]);

  useEffect(() => {
    if (!open || !acknowledge) return;
    const displayed = () => {
      if (document.visibilityState === "visible") {
        void window.twc.releaseNotesDisplayed().catch(() => {});
      }
    };
    displayed();
    document.addEventListener("visibilitychange", displayed);
    return () => document.removeEventListener("visibilitychange", displayed);
  }, [open, acknowledge]);

  const release = notes?.releases.find(item => item.version === selected);
  return <dialog ref={dialog} className="dialog form-surface release-notes-dialog" aria-labelledby="release-notes-title"
    onClose={() => { setOpen(false); setAcknowledge(false); }}>
    <div className="dialog-head"><h2 id="release-notes-title">What's New</h2></div>
    <p>TWC Spotify Scheduler{notes ? ` · Installed version ${notes.installedVersion}` : ""}</p>
    {!!notes?.releases.length && <label>Release version
      <select value={selected} onChange={event => setSelected(event.target.value)}>
        <option value={notes.installedVersion}>{notes.installedVersion} (installed)</option>
        {notes.releases.filter(item => item.version !== notes.installedVersion).map(item =>
          <option key={item.version} value={item.version}>{item.version}</option>)}
      </select>
    </label>}
    {release ? <article>
      <h3>Version {release.version}</h3>
      <p>Released <time dateTime={release.date}>{new Date(release.date).toLocaleDateString(undefined, { dateStyle: "long" })}</time></p>
      {release.sections.map((section, index) => <section key={index}>
        {section.title && <h4>{section.title}</h4>}
        {groupLines(section.lines).map((group, groupIndex) => group.bullet
          ? <ul key={groupIndex}>{group.lines.map((line, lineIndex) => <li key={lineIndex}>{line}</li>)}</ul>
          : <p key={groupIndex}>{group.lines.join("\n")}</p>)}
      </section>)}
    </article> : <p role="status">{loading ? "Loading release notes…" : notes?.unavailable
      ? "Release notes are unavailable. Cached notes appear here when available."
      : "No release notes are available for this version."}</p>}
    <div className="dialog-actions"><button type="button" className="subtle" onClick={() => dialog.current?.close()}>Close</button></div>
  </dialog>;
}

function groupLines(lines: { text: string; bullet: boolean }[]) {
  const groups: { bullet: boolean; lines: string[] }[] = [];
  for (const line of lines) {
    const previous = groups.at(-1);
    if (previous?.bullet === line.bullet) previous.lines.push(line.text);
    else groups.push({ bullet: line.bullet, lines: [line.text] });
  }
  return groups;
}
