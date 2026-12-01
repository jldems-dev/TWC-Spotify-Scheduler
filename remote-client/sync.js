(() => {
  const view = document.getElementById("configuration");
  if (view.dataset.syncInitialized === "true") return;
  view.dataset.syncInitialized = "true";

  const status = document.getElementById("status");
  const connection = document.getElementById("sync-connection");
  const errorMessage = document.getElementById("sync-error");
  const empty = document.getElementById("sync-empty");
  const button = document.getElementById("sync");
  let displayed;
  const groups = [
    ["General and playback settings", data => Object.entries(data.settings).map(([name, value]) => ({ name, value })).concat({ name: "Scheduler timezone", value: data.timeZone })],
    ["Music schedules", data => data.schedules.filter(item => !item.quiet)],
    ["Quiet Hours", data => data.schedules.filter(item => item.quiet)],
    ["Custom dates and holidays", data => data.exceptions],
    ["Playlists", data => data.playlists],
    ["Announcements", data => data.announcements],
    ["Announcement schedules", data => data.announcementSchedules.map(item => ({ ...item, assigned: data.assignment.announcements.includes(item.id) }))],
    ["Advertisements", data => data.advertisements],
    ["Advertisement schedules", data => data.advertisementSchedules.map(item => ({ ...item, assigned: data.assignment.advertisements.includes(item.id) }))],
  ];
  async function refresh() {
    try {
      const result = await window.connection.syncStatus();
      const connectionLabel = result.connected ? "Connected" : "Offline";
      if (connection.textContent !== connectionLabel) connection.textContent = connectionLabel;
      connection.dataset.online = String(result.connected);
      const summary = [
        result.sync,
        result.lastSyncLabel && "Last sync " + result.lastSyncLabel,
        result.lastExecution && "Last playback: " + result.lastExecution.phase,
        result.pendingReports && "Pending playback reports: " + result.pendingReports,
      ].filter(Boolean).join(" · ");
      if (status.textContent !== summary) status.textContent = summary;
      const data = result.manifest;
      empty.hidden = !!data;
      if (displayed === data?.version) return;
      displayed = data?.version;
      const openGroups = new Set([...view.querySelectorAll("details[open]")].map(group => group.dataset.label));
      view.replaceChildren();
      if (!data) return;
      const labelFor = value => Object.hasOwn(result.displayLabels, value) ? result.displayLabels[value] : value;
      for (const [label, rows] of groups) {
        const group = document.createElement("details");
        const heading = document.createElement("summary");
        const entries = rows(data);
        group.dataset.label = label;
        group.open = openGroups.has(label);
        heading.textContent = label;
        const count = document.createElement("span");
        count.textContent = String(entries.length);
        heading.append(count);
        const list = document.createElement("ul");
        for (const row of entries) {
          const item = document.createElement("li");
          const fields = document.createElement("dl");
          for (let [key, value] of Object.entries(row)) {
            if (key === "id") continue;
            if (["date", "name", "start", "end", "time"].includes(key)) value = labelFor(value);
            if ((key === "dates" || key === "times") && Array.isArray(value)) value = value.map(labelFor).join(", ");
            const term = document.createElement("dt");
            const definition = document.createElement("dd");
            const words = key.replace(/([a-z])([A-Z])/g, "$1 $2");
            term.textContent = words.charAt(0).toUpperCase() + words.slice(1);
            definition.textContent = value ?? "";
            fields.append(term, definition);
          }
          item.append(fields);
          list.append(item);
        }
        if (entries.length) group.append(heading, list);
        else {
          const note = document.createElement("p");
          note.textContent = "No entries";
          group.append(heading, note);
        }
        view.append(group);
      }
    } catch { status.textContent = "Synchronization status is unavailable."; }
  }
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "Syncing…";
    errorMessage.hidden = true;
    try { await window.connection.syncNow(); }
    catch { errorMessage.textContent = "Could not start synchronization."; errorMessage.hidden = false; }
    finally { button.disabled = false; button.textContent = "Sync now"; void refresh(); }
  });
  void refresh();
  setInterval(refresh, 1000);
})();
