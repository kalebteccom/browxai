// Replay panel: the page elements the agent acted on.
//
// One row per action that carried a target (a ref, a selector or a box), in
// the order the agent did them. Rows already played are dimmed, the row at the
// playhead is marked, and a click seeks the replay and opens the target in a
// details pane. The panel reads only the action/call events the manifest
// declared, which the archive already holds masked.
registerPanel({
  id: "element-targets",
  title: "Elements",
  eventTypes: ["action/call"],
  mount(root, api) {
    const calls = api.events("action/call").filter((event) => {
      const target = event.payload && event.payload.target;
      return target && typeof target === "object";
    });

    if (calls.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No action in this artifact targeted an element.";
      root.append(empty);
      return;
    }

    const describe = (target) => target.selector || target.ref || "(box only)";
    const box = (target) => {
      const b = target.bbox;
      if (!Array.isArray(b) || b.length !== 4) return "";
      return b.map((n) => Math.round(Number(n))).join(", ");
    };

    const list = document.createElement("div");
    list.className = "list";
    const detailsPane = document.createElement("section");
    detailsPane.className = "details-pane";
    detailsPane.tabIndex = 0;
    detailsPane.setAttribute("aria-label", "Selected element");
    const placeholder = document.createElement("p");
    placeholder.className = "details-empty";
    placeholder.textContent = "Select a row to see its details.";
    const details = document.createElement("dl");
    details.className = "details";
    detailsPane.append(placeholder);
    root.append(list, detailsPane);

    const showDetails = (event) => {
      const target = event.payload.target;
      details.replaceChildren();
      const add = (label, value) => {
        if (value === "") return;
        const term = document.createElement("dt");
        term.textContent = label;
        const def = document.createElement("dd");
        def.textContent = value;
        details.append(term, def);
      };
      add("Action", String(event.payload.tool || ""));
      add("Time", (event.t / 1000).toFixed(2) + " s");
      add("Selector", typeof target.selector === "string" ? target.selector : "");
      add("Ref", typeof target.ref === "string" ? target.ref : "");
      add("Box (x, y, width, height)", box(target));
      detailsPane.replaceChildren(details);
    };

    const rows = calls.map((event) => {
      const target = event.payload.target;
      const row = document.createElement("button");
      row.type = "button";
      row.className = "target-row";
      // The player moves the playhead to data-t when this row is clicked.
      row.dataset.t = String(Math.round(event.t));

      const time = document.createElement("span");
      time.className = "target-time";
      time.textContent = (event.t / 1000).toFixed(2) + " s";
      const tool = document.createElement("span");
      tool.className = "target-tool";
      tool.textContent = String(event.payload.tool || "");
      const what = document.createElement("span");
      what.className = "target-what";
      const label = describe(target);
      what.textContent = label;
      what.title = label;
      row.append(time, tool, what);

      row.addEventListener("click", () => {
        for (const other of rows) other.removeAttribute("aria-pressed");
        row.setAttribute("aria-pressed", "true");
        showDetails(event);
      });
      list.append(row);
      return row;
    });

    list.addEventListener("keydown", (ev) => {
      const idx = rows.indexOf(ev.target);
      if (idx < 0) return;
      let next = -1;
      if (ev.key === "ArrowUp") next = Math.max(0, idx - 1);
      else if (ev.key === "ArrowDown") next = Math.min(rows.length - 1, idx + 1);
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = rows.length - 1;
      if (next < 0) return;
      ev.preventDefault();
      rows[next].focus();
    });

    // Called with the playhead on every seek.
    api.onSeek((t) => {
      let latest = null;
      for (const row of rows) {
        const past = Number(row.dataset.t) <= t;
        row.toggleAttribute("data-past", past);
        row.removeAttribute("aria-current");
        if (past) latest = row;
      }
      if (latest) {
        latest.setAttribute("aria-current", "true");
        latest.scrollIntoView({ block: "nearest" });
      }
    });
  },
});
