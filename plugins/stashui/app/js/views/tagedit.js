// Edit a tag: picture (upload, link, paste, drop), name, aliases, description, the tags above and below it.

import { esc, icon, errorToast, toast, confirmDialog, promptDialog, openDrawer } from "../ui.js";
import { t } from "../i18n.js";
import { gql, getTag } from "../api.js";
import { tagPicker, tagsCache } from "./tagpicker.js";

// opts: { onSaved(), onDeleted() }
export async function openTagEditor(id, opts = {}) {
  let tag;
  try {
    tag = await getTag(id);
    if (!tag) throw new Error(t("This tag no longer exists"));
  } catch (e) {
    return errorToast(e, "Edit tag");
  }
  const hasPic = !!tag.image_path && !/default=true/.test(tag.image_path);
  let image; // undefined = unchanged, null = remove, string = new (link or data: URL)

  const d = openDrawer({
    title: t("Edit tag"),
    body: `
      <section class="kb-pe-photo">
        <div class="kb-pe-img" data-drop title="${esc(t("Drop or paste a picture here"))}"><img alt="" data-img src="${hasPic ? esc(tag.image_path) : ""}"${hasPic ? "" : ' class="is-empty"'}></div>
        <div class="kb-pe-photo-tools">
          <b>${t("Picture")}</b>
          <button type="button" class="kb-btn" data-upload>${icon("camera")}${t("Upload")}</button>
          <button type="button" class="kb-btn" data-imglink>${t("From a link")}</button>
          <button type="button" class="kb-btn is-ghost" data-imgdel title="${esc(t("Remove the picture – Stash shows its default image again"))}"${hasPic ? "" : " hidden"}>${icon("image")}${t("Default image")}</button>
          <small class="kb-hint">${t("Or drop / paste a picture onto it.")}</small>
          <input type="file" accept="image/*" data-file hidden>
        </div>
      </section>
      <label class="kb-form-row"><span>${t("Name")}</span><input class="kb-field" data-e="name" value="${esc(tag.name)}"></label>
      <label class="kb-form-row"><span>${t("Aliases (comma separated)")}</span><input class="kb-field" data-e="aliases" value="${esc(tag.aliases.join(", "))}"></label>
      <label class="kb-form-row"><span>${t("Description")}</span><textarea class="kb-field" data-e="description" rows="4">${esc(tag.description || "")}</textarea></label>
      <div class="kb-form-row"><span>${t("Parent tags")}</span><div class="kb-tagpick" data-parents></div></div>
      <div class="kb-form-row"><span>${t("Sub-tags")}</span><div class="kb-tagpick" data-kids></div></div>`,
    foot: `<button class="kb-btn is-danger" data-del>${t("Delete tag")}</button><span class="kb-spacer"></span><button class="kb-btn" data-cancel>${t("Cancel")}</button><button class="kb-btn is-primary" data-save>${t("Save")}</button>`,
  });
  const el = d.el;
  el.classList.add("kb-pe", "kb-pe-studio");
  const $ = (s) => el.querySelector(s);
  const v = (k) => $(`[data-e="${k}"]`).value;
  const ids = (list) => (list || []).map((x) => x.id);
  const parents = tagPicker($("[data-parents]"), { include: ids(tag.parents), hide: [tag.id], allowCreate: true, placeholder: t("Add a parent tag") });
  const kids = tagPicker($("[data-kids]"), { include: ids(tag.children), hide: [tag.id], allowCreate: true, placeholder: t("Add a sub-tag") });

  // ---- Picture
  const setImage = (x) => {
    image = x;
    $("[data-img]").src = x === null ? "" : x;
    $("[data-img]").classList.toggle("is-empty", x === null);
    $("[data-imgdel]").hidden = x === null;
  };
  const takeFile = (file) => {
    if (!file || !/^image\//.test(file.type)) return;
    const r = new FileReader();
    r.onload = () => setImage(r.result);
    r.onerror = () => errorToast(r.error, "Picture");
    r.readAsDataURL(file);
  };
  $("[data-upload]").onclick = () => $("[data-file]").click();
  $("[data-file]").onchange = (e) => takeFile(e.target.files[0]);
  $("[data-imglink]").onclick = async () => {
    const u = await promptDialog({ title: t("Picture from a link"), label: t("Address of the picture"), ok: t("Use") });
    if (u && /^https?:\/\//i.test(u.trim())) setImage(u.trim());
  };
  $("[data-imgdel]").onclick = () => setImage(null);
  const drop = $("[data-drop]");
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("is-over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("is-over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("is-over");
    const f = [...(e.dataTransfer.files || [])].find((x) => /^image\//.test(x.type));
    if (f) return takeFile(f);
    const u = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain");
    if (/^https?:\/\//i.test(u)) setImage(u.trim());
  });
  el.addEventListener("paste", (e) => {
    const f = [...(e.clipboardData.files || [])].find((x) => /^image\//.test(x.type));
    if (!f) return;
    e.preventDefault();
    takeFile(f);
  });

  // ---- Save, delete
  const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  $("[data-cancel]").onclick = d.close;
  $("[data-save]").onclick = async () => {
    const btn = $("[data-save]");
    const i = { id: tag.id, name: v("name").trim(), description: v("description"), aliases: v("aliases").split(",").map((a) => a.trim()).filter(Boolean) };
    // only what was changed is sent
    if (image !== undefined) i.image = image;
    if (!same(parents.include, ids(tag.parents))) i.parent_ids = parents.include;
    if (!same(kids.include, ids(tag.children))) i.child_ids = kids.include;
    btn.disabled = true;
    try {
      await gql(`mutation($i: TagUpdateInput!) { tagUpdate(input: $i) { id } }`, { i });
      tagsCache(true);
      toast(t("Tag saved"), "ok");
      d.close();
      if (opts.onSaved) opts.onSaved();
    } catch (e) {
      btn.disabled = false;
      errorToast(e, "Save");
    }
  };
  $("[data-del]").onclick = async () => {
    const r = await confirmDialog({ title: t("Delete tag “{name}”?", { name: tag.name }), text: t("The tag is removed from all items. The items themselves stay."), ok: t("Delete"), danger: true });
    if (!r.ok) return;
    try {
      await gql(`mutation($id: ID!) { tagDestroy(input: { id: $id }) }`, { id: tag.id });
      tagsCache(true);
      d.close();
      toast(t("Tag deleted"), "ok");
      if (opts.onDeleted) opts.onDeleted();
    } catch (e) {
      errorToast(e, "Delete");
    }
  };
}
