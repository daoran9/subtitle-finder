import { groupSource, normalizeGroups, sourceSections } from "./source-groups.js";

export function sourcePicker(selects, apiUrl, report, openSettings) {
  const dialog = document.querySelector("#sourceEditor");
  const list = document.querySelector("#groupList");
  const notice = document.querySelector("#groupNotice");
  const create = document.querySelector("#groupNew");
  const close = dialog.querySelector("#groupClose");
  const use = dialog.querySelector("#groupUse");
  const name = dialog.querySelector("#groupName");
  const options = dialog.querySelector("#groupOptions");
  const note = dialog.querySelector("output");
  const save = dialog.querySelector("#groupSave");
  const labels = new Map([...selects.single.options].map(item => [item.value, item.text]));
  const singles = document.createElement("optgroup");
  singles.label = "单独来源";
  singles.append(...[...selects.single.options].slice(1));
  selects.single.append(singles);
  let choices = normalizeGroups({ groups: [] });
  let origin;
  let editing;
  let saving = false;
  let pending = Promise.resolve();
  let restoring = false;

  for (const [title, members] of sourceSections) {
    const section = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = title;
    section.append(legend);
    for (const key of members) {
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = key;
      label.append(box, labels.get(key).split("（")[0]);
      section.append(label);
    }
    options.append(section);
  }
  const boxes = [...options.querySelectorAll("input")];
  const selected = () => boxes.filter(box => box.checked).map(box => box.value);
  options.onchange = () => { note.textContent = "已选 " + selected().length + " 个来源"; };

  function action(label, handler) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = handler;
    return button;
  }

  function renderGroups() {
    list.replaceChildren();
    if (!choices.groups.length) {
      list.textContent = "还没有组合。新建后可在搜索、批量和监测中使用。";
    }
    for (const item of choices.groups) {
      const row = document.createElement("div");
      row.className = "group-row";
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = item.name;
      const members = document.createElement("small");
      members.textContent = item.members.map(key => labels.get(key).split("（")[0]).join("、");
      info.append(title, members);
      const edit = action("编辑", () => openEditor(item));
      edit.dataset.group = item.id;
      const menu = document.createElement("div");
      menu.className = "group-actions";
      menu.hidden = true;
      const more = action("⋯", () => {
        menu.hidden = !menu.hidden;
        more.setAttribute("aria-expanded", String(!menu.hidden));
      });
      more.setAttribute("aria-label", item.name + " 更多操作");
      more.setAttribute("aria-expanded", "false");
      menu.append(action("复制", () => openEditor(item, "copy")),
        action("重命名", () => openEditor(item, "rename")),
        action("删除", () => removeGroup(item)));
      row.append(info, edit, more, menu);
      list.append(row);
    }
  }

  function render() {
    renderGroups();
    for (const [field, select] of Object.entries(selects)) {
      select.querySelectorAll("optgroup[data-groups], option[value=manage]").forEach(el => el.remove());
      if (choices.groups.length) {
        const group = document.createElement("optgroup");
        group.label = "我的组合";
        group.dataset.groups = "";
        for (const item of choices.groups) group.append(new Option(item.name, item.id));
        select.options[0].after(group);
      }
      select.add(new Option("管理字幕源组合…", "manage"));
      select.value = choices[field];
    }
  }

  function persist(next) {
    const request = pending.catch(() => {}).then(async () => {
      const response = await fetch(apiUrl("/api/settings"), {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceChoices: next }),
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.detail || data.error || "来源保存失败");
    });
    pending = request;
    return request;
  }

  function openEditor(item, mode = "edit") {
    if (saving) return;
    const rename = mode === "rename";
    editing = mode === "copy" ? null : item;
    document.querySelector("#sourceEditorTitle").textContent = rename ? "重命名组合"
      : mode === "copy" ? "复制组合" : item ? "编辑组合" : "新建组合";
    name.value = mode === "copy" ? item.name.slice(0, 37) + " 副本" : item?.name || "";
    boxes.forEach(box => box.checked = Boolean(item?.members.includes(box.value)));
    options.hidden = document.querySelector("#groupHint").hidden = rename;
    use.hidden = !origin || rename || selects[origin].disabled;
    note.textContent = "";
    if (!rename) options.onchange();
    dialog.showModal();
    dialog.scrollTop = 0;
    name.select();
  }

  create.onclick = () => openEditor();
  close.onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };

  for (const [field, select] of Object.entries(selects)) {
    select.addEventListener("change", event => {
      if (select.value === "manage") {
        event.stopImmediatePropagation();
        select.value = choices[field];
        void openSettings("sources", field);
        return;
      }
      if (restoring) return;
      choices = { ...choices, [field]: select.value };
      void persist(choices).catch(error => report(error.message, "error"));
    }, true);
  }
  async function removeGroup(item) {
    if (saving || !confirm("删除「" + item.name + "」？使用它的入口会切回本地字幕库，已开始的批次和监测保留原来源。")) return;
    const next = { ...choices, groups: choices.groups.filter(group => group.id !== item.id) };
    for (const field of Object.keys(selects)) if (next[field] === item.id) next[field] = "local";
    await apply(next, item.id, "已删除组合");
  }

  function saveGroup(selectAfter) {
    const id = editing?.id || "set-" + Date.now().toString(36);
    const item = { id, name: name.value, members: selected() };
    const groups = editing ? choices.groups.map(group => group.id === id ? item : group) : [...choices.groups, item];
    const next = { ...choices, groups };
    if (selectAfter) {
      if (!origin || selects[origin].disabled) {
        note.textContent = "当前任务正在使用该入口，请先保存组合，稍后再选用";
        return;
      }
      next[origin] = id;
    }
    void apply(next, id, selectAfter ? "已保存并选用" : "组合已保存", selectAfter ? origin : null);
  }

  async function apply(next, id, message, selectedField) {
    if (saving) return;
    saving = true;
    const controls = [save, use, close, name, ...boxes, create, ...list.querySelectorAll("button")];
    try {
      const checked = normalizeGroups(next);
      controls.forEach(control => control.disabled = true);
      await persist(checked);
      const changed = Object.keys(selects).filter(field => checked[field] !== choices[field] || choices[field] === id);
      choices = checked;
      render();
      if (dialog.open) dialog.close();
      restoring = true;
      for (const field of changed) {
        selects[field].dispatchEvent(new CustomEvent("change", { detail: { groupRefresh: field !== selectedField } }));
      }
      notice.textContent = message;
      const edited = [...list.querySelectorAll("[data-group]")].find(button => button.dataset.group === id);
      if (edited) edited.focus();
    } catch (error) {
      (dialog.open ? note : notice).textContent = error.message;
    } finally {
      saving = restoring = false;
      controls.forEach(control => control.disabled = false);
    }
  }

  save.onclick = () => saveGroup(false);
  use.onclick = () => saveGroup(true);
  return {
    get saving() { return saving; },
    begin(field) {
      origin = field;
      notice.textContent = "";
      renderGroups();
    },
    restore(value) {
      choices = normalizeGroups(value || { groups: [] });
      render();
      restoring = true;
      if (choices.single === "addic7ed") selects.single.dispatchEvent(new Event("change"));
      restoring = false;
    },
    restoreLegacyMonitor(source) {
      if (!choices.groups.length && ["all", "local", "drive115"].includes(source)) {
        choices.monitor = selects.monitor.value = source;
      }
    },
    restoreLegacyBatch(source) {
      if (choices.groups.length || choices.batch !== "all") return;
      choices.batch = selects.batch.value = source;
    },
    snapshot(select) {
      const item = choices.groups.find(group => group.id === select.value);
      return item ? { source: groupSource(item.members), name: item.name }
        : { source: select.value, name: select.selectedOptions[0].text };
    },
  };
}
