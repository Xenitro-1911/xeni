// Projects (F6): a dot per project folder in island 1's "projects" layer (the shared dot grid);
// clicking one opens it in its IDE (main starts it). A "+" dot adds a project, and the pencil
// button switches to edit mode, where clicking a project edits it. The form (add/edit) replaces
// the grid inside the layer. Hovering a dot shows its details in island 2.
// Loaded after app.js, dotgrid.js, launcher.js and shelf.js, whose globals it uses
// (createDotGrid, registerFeature, FEATURE_COLORS, svgIcon, SHELF_PREVIEW_DELAY_MS, isExpanded,
// holdPanelOpen, releasePanelHold, requestKeyboard, releaseFieldFocus).
//
// Main keeps the list and every path: the page gets names, IDE names and shortened display
// paths, and refers to projects by id and to a newly chosen folder by a one-time token. All
// text is set with textContent.
//
// Timers: the preview delay, the 1.5 s message after opening, and the 3 s remove confirmation.

const PROJECT_MESSAGE_MS = 1500;
const PROJECT_REMOVE_CONFIRM_MS = 3000;
const PROJECT_NAME_MAX = 40;
const PROJECT_PREVIEW_PATH_CHARS = 60;

// Dot colours: blues and their neighbours, picked by a stable hash of the lower-case name.
const PROJECT_COLORS = [
  '#1e88e5', // azure
  '#1565c0', // cobalt
  '#4fa3e0', // sky
  '#3949ab', // indigo
  '#00acc1', // cyan
  '#00897b', // teal
  '#7986cb', // periwinkle
  '#283e8f', // navy-ish
  '#5c6bc0', // soft indigo
  '#0277bd', // deep sky
  '#26a69a', // sea green
  '#6a8fd8', // cornflower
];

const PROJECT_IDES = [
  { type: 'vscode', name: 'VS Code' },
  { type: 'intellij', name: 'IntelliJ IDEA' },
  { type: 'pycharm', name: 'PyCharm' },
];
const PROJECT_IDE_NAMES = Object.fromEntries(PROJECT_IDES.map((ide) => [ide.type, ide.name]));

// Fixed messages for main's codes.
const PROJECT_OPEN_FAILURES = {
  'folder-missing': 'Folder not found',
  'ide-missing': 'IDE not found: choose it again in edit mode',
  'launch-failed': "Couldn't start the IDE",
  'rate-limited': 'Please wait a moment',
};
const PROJECT_FORM_ERRORS = {
  busy: 'Another dialog is open',
  'invalid-folder': 'Choose a folder on a local drive',
  'invalid-name': 'Enter a name (1 to 40 characters)',
  'invalid-ide': 'Choose an IDE',
  'wrong-ide': "That file isn't the IDE's program",
  'token-expired': 'Choose the folder again',
  'too-many': 'You can add up to 50 projects',
  'not-found': 'This project no longer exists',
  failed: 'Something went wrong',
};

const PROJECTS_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
const PENCIL_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 5.5l4 4L9 19H5v-4z"/><path d="M13 7l4 4"/></svg>';
const PLUS_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 6v12M6 12h12"/></svg>';
const FORM_BACK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 6 8.5 12l6 6"/></svg>';

let projectsData = { lastIde: 'vscode', projects: [] };
let projectsEditing = false; // edit mode: clicking a project edits it
let projectsLayerOpen = false;
let projectsPreviewTimer = null;
let projectsMessageTimer = null;

// --- Small helpers -------------------------------------------------------------------------------

function projectEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// FNV-1a (32-bit) of the lower-case name: a project keeps its colour.
function projectColor(name) {
  let hash = 0x811c9dc5;
  for (const char of name.toLowerCase()) {
    const code = char.codePointAt(0);
    hash ^= code & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
    if (code > 0xff) {
      hash ^= code >>> 8;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return PROJECT_COLORS[hash % PROJECT_COLORS.length];
}

// White or dark text, whichever reads better on the colour.
function projectTextColor(hex) {
  const value = parseInt(hex.slice(1), 16);
  const channel = (shift) => {
    const c = ((value >> shift) & 0xff) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
  return luminance > 0.36 ? '#0d1b2e' : '#ffffff';
}

// The first character (a whole Unicode character, not half a surrogate pair), upper case.
function projectInitial(name) {
  const first = Array.from(name)[0] || '?';
  return first.toUpperCase();
}

// Long text keeps its start and end.
function cutMiddle(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = Math.ceil((max - 1) / 2);
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (max - 1 - head)).join('')}`;
}

// --- The layer: grid view, pencil, form view ----------------------------------------------------------

const projectsContent = projectEl('div', 'projects-content');
const projectsGridView = projectEl('div', 'projects-grid-view');
const projectsGrid = createDotGrid('projects-grid');
projectsGridView.append(projectsGrid.el);

const projectsPencil = projectEl('div', 'projects-pencil');
projectsPencil.setAttribute('role', 'button');
projectsPencil.setAttribute('aria-label', 'Edit projects');
projectsPencil.append(svgIcon(PENCIL_ICON));
projectsPencil.addEventListener('click', () => setProjectsEditing(!projectsEditing));

const projectsForm = projectEl('div', 'projects-form');
projectsContent.append(projectsGridView, projectsPencil, projectsForm);

const projectsPreview = projectEl('div', 'projects-preview');
projectsPreview.hidden = true;
document.querySelector('.island-2 .island-content').append(projectsPreview);

const projectDots = new Map(); // id -> dot element
const projectAddDot = projectEl('div', 'grid-dot project-add');
projectAddDot.setAttribute('role', 'button');
projectAddDot.setAttribute('aria-label', 'Add a project');
projectAddDot.append(svgIcon(PLUS_ICON));
projectAddDot.addEventListener('click', () => openProjectForm(null));
projectAddDot.addEventListener('mouseenter', () => schedulePreview(() => showPreviewLines([['projects-preview-name', 'Add a project']])));
projectAddDot.addEventListener('mouseleave', onProjectDotLeave);

function setProjectsEditing(on) {
  projectsEditing = on;
  projectsContent.classList.toggle('editing', on);
  projectsPencil.classList.toggle('active', on);
}

function makeProjectDot(id) {
  const el = projectEl('div', 'grid-dot project-dot');
  el.setAttribute('role', 'button');
  el.dataset.id = id;
  el.append(projectEl('span', 'project-initial'));
  el.addEventListener('click', () => onProjectDotClick(id));
  el.addEventListener('mouseenter', () => schedulePreview(() => showProjectPreview(id)));
  el.addEventListener('mouseleave', onProjectDotLeave);
  return el;
}

function fillProjectDot(el, project) {
  const color = projectColor(project.name);
  el.style.setProperty('--dot-color', color);
  el.style.setProperty('--dot-text', projectTextColor(color));
  el.setAttribute('aria-label', project.name);
  el.classList.toggle('missing', project.missing === true);
  el.firstChild.textContent = projectInitial(project.name);
}

function rebuildProjectDots() {
  const seen = new Set();
  const elements = [];
  for (const project of projectsData.projects) {
    let el = projectDots.get(project.id);
    if (!el) {
      el = makeProjectDot(project.id);
      projectDots.set(project.id, el);
    }
    fillProjectDot(el, project);
    elements.push(el);
    seen.add(project.id);
  }
  for (const id of projectDots.keys()) if (!seen.has(id)) projectDots.delete(id);
  projectsGrid.setDots([...elements, projectAddDot]);
  if (projectsLayerOpen && !projectsForm.classList.contains('open')) showEmptyHint();
}

// Main's list: { lastIde, projects: [{ id, name, ide, ideName, displayPath, missing }] }, checked
// again here (only the fields used, with the expected types).
function acceptProjects(list) {
  if (!list || typeof list !== 'object' || !Array.isArray(list.projects)) return;
  projectsData = {
    lastIde: PROJECT_IDE_NAMES[list.lastIde] ? list.lastIde : 'vscode',
    projects: list.projects
      .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.name && PROJECT_IDE_NAMES[p.ide])
      .map((p) => ({
        id: p.id,
        name: p.name,
        ide: p.ide,
        ideName: PROJECT_IDE_NAMES[p.ide],
        displayPath: typeof p.displayPath === 'string' ? p.displayPath : '',
        missing: p.missing === true,
      })),
  };
  rebuildProjectDots();
}

window.xeni.onProjects(acceptProjects);

// --- Preview and messages (island 2) --------------------------------------------------------------

function schedulePreview(show) {
  clearTimeout(projectsPreviewTimer);
  projectsPreviewTimer = setTimeout(() => {
    projectsPreviewTimer = null;
    if (isExpanded() && projectsLayerOpen && projectsMessageTimer === null) show();
  }, SHELF_PREVIEW_DELAY_MS);
}

function onProjectDotLeave() {
  clearTimeout(projectsPreviewTimer);
  projectsPreviewTimer = null;
  if (projectsMessageTimer === null) showEmptyHint();
}

// lines: [[className, text], ...]
function showPreviewLines(lines) {
  projectsPreview.replaceChildren(...lines.map(([className, text]) => projectEl('div', className, text)));
  projectsPreview.hidden = false;
}

function hideProjectsPreview() {
  clearTimeout(projectsPreviewTimer);
  projectsPreviewTimer = null;
  projectsPreview.hidden = true;
  projectsPreview.replaceChildren();
}

// No projects yet: island 2 says how to start.
function showEmptyHint() {
  if (projectsLayerOpen && projectsData.projects.length === 0) {
    showPreviewLines([['projects-preview-name', 'Add your first project']]);
  } else {
    hideProjectsPreview();
  }
}

function showProjectPreview(id) {
  const project = projectsData.projects.find((p) => p.id === id);
  if (!project) return;
  const lines = [
    ['projects-preview-name', project.name],
    ['projects-preview-detail', project.ideName],
    ['projects-preview-path', cutMiddle(project.displayPath, PROJECT_PREVIEW_PATH_CHARS)],
  ];
  if (project.missing) lines.push(['projects-preview-detail', 'Folder not found']);
  showPreviewLines(lines);
}

// A short message in island 2 for PROJECT_MESSAGE_MS.
function showProjectMessage(text) {
  clearTimeout(projectsPreviewTimer);
  projectsPreviewTimer = null;
  showPreviewLines([['projects-preview-name', text]]);
  clearTimeout(projectsMessageTimer);
  projectsMessageTimer = setTimeout(() => {
    projectsMessageTimer = null;
    showEmptyHint();
  }, PROJECT_MESSAGE_MS);
}

function clearProjectMessage() {
  clearTimeout(projectsMessageTimer);
  projectsMessageTimer = null;
}

// --- Opening a project ---------------------------------------------------------------------------

function onProjectDotClick(id) {
  if (projectsEditing) {
    openProjectForm(id);
    return;
  }
  const dot = projectDots.get(id);
  if (dot) {
    dot.classList.remove('pulse');
    void dot.offsetWidth; // restart the pulse
    dot.classList.add('pulse');
  }
  const project = projectsData.projects.find((p) => p.id === id);
  window.xeni
    .projectsOpen(id)
    .then((result) => {
      if (result && result.ok) {
        showProjectMessage(`Opening in ${project ? project.ideName : 'the IDE'}…`);
      } else {
        showProjectMessage(PROJECT_OPEN_FAILURES[result && result.error] || PROJECT_OPEN_FAILURES['launch-failed']);
      }
    })
    .catch(() => showProjectMessage(PROJECT_OPEN_FAILURES['launch-failed']));
}

projectsGrid.el.addEventListener('animationend', (event) => {
  if (event.animationName === 'project-pulse') event.target.closest('.project-dot')?.classList.remove('pulse');
});

// --- The form (add / edit) -------------------------------------------------------------------------
// Replaces the grid inside the layer. While it is open the panel stays open (holdPanelOpen), the
// name field gets the keyboard through the data-needs-keyboard mechanism, and Escape cancels.

const form = {
  id: null, // the project being edited, or null when adding
  token: null, // a newly chosen folder
  nameAutoFilled: false,
  ide: 'vscode',
  needIde: null, // the IDE type main couldn't find, until it is located
  removeArmed: false,
  removeTimer: null,
  busy: false, // a dialog or save is in flight
};

const formTitle = projectEl('div', 'projects-form-title');
const formBack = projectEl('div', 'projects-form-back');
formBack.setAttribute('role', 'button');
formBack.setAttribute('aria-label', 'Back');
formBack.append(svgIcon(FORM_BACK_ICON));
formBack.addEventListener('click', () => closeProjectForm());
const formHeader = projectEl('div', 'projects-form-header');
formHeader.append(formBack, formTitle);

const formFolderButton = projectEl('button', 'projects-button', 'Choose folder…');
formFolderButton.type = 'button';
const formFolderPath = projectEl('div', 'projects-form-path');
const formFolderRow = projectEl('div', 'projects-folder-row');
formFolderRow.append(formFolderButton, formFolderPath);

const formName = document.createElement('input');
formName.className = 'projects-input';
formName.type = 'text';
formName.maxLength = PROJECT_NAME_MAX;
formName.placeholder = 'Name';
formName.spellcheck = false;
formName.setAttribute('aria-label', 'Project name');
formName.dataset.needsKeyboard = '';

const formIdes = projectEl('div', 'projects-ides');
formIdes.setAttribute('role', 'radiogroup');
const formIdeChips = PROJECT_IDES.map(({ type, name }) => {
  const chip = projectEl('div', 'projects-chip', name);
  chip.setAttribute('role', 'radio');
  chip.dataset.ide = type;
  chip.addEventListener('click', () => {
    form.ide = type;
    form.needIde = null;
    renderForm();
  });
  formIdes.append(chip);
  return chip;
});

const formSave = projectEl('button', 'projects-button primary', 'Save');
formSave.type = 'button';
const formCancel = projectEl('button', 'projects-button', 'Cancel');
formCancel.type = 'button';
const formRemove = projectEl('button', 'projects-button danger', 'Remove');
formRemove.type = 'button';
const formActions = projectEl('div', 'projects-actions');
formActions.append(formSave, formCancel, formRemove);
const formError = projectEl('div', 'projects-form-error');

projectsForm.append(formHeader, formFolderRow, formName, formIdes, formActions, formError);

function openProjectForm(id) {
  const project = id ? projectsData.projects.find((p) => p.id === id) : null;
  if (id && !project) return;
  hideProjectsPreview();
  clearProjectMessage();
  disarmRemove();
  Object.assign(form, {
    id: project ? project.id : null,
    token: null,
    nameAutoFilled: false,
    ide: project ? project.ide : projectsData.lastIde,
    needIde: null,
    busy: false,
  });
  formTitle.textContent = project ? 'Edit project' : 'Add a project';
  formName.value = project ? project.name : '';
  formFolderPath.textContent = project ? cutMiddle(project.displayPath, PROJECT_PREVIEW_PATH_CHARS) : 'No folder chosen';
  formError.textContent = '';
  formRemove.hidden = !project;
  projectsForm.classList.add('open');
  projectsContent.classList.add('form-open');
  holdPanelOpen('projects-form');
  renderForm();
}

// Back to the grid (cancel, back arrow, Escape, saved, or the layer closing).
function closeProjectForm() {
  if (!projectsForm.classList.contains('open')) return;
  clearPendingFieldFocus();
  releaseFieldFocus(); // the name field's keyboard goes back
  disarmRemove();
  projectsForm.classList.remove('open');
  projectsContent.classList.remove('form-open');
  form.token = null;
  releasePanelHold('projects-form');
  showEmptyHint();
}

function formNameValid() {
  const name = formName.value.trim();
  const chars = Array.from(name).length;
  return chars >= 1 && chars <= PROJECT_NAME_MAX;
}

function renderForm() {
  for (const chip of formIdeChips) {
    const on = chip.dataset.ide === form.ide;
    chip.classList.toggle('selected', on);
    chip.setAttribute('aria-checked', String(on));
  }
  if (form.needIde) {
    formSave.textContent = `Locate ${PROJECT_IDE_NAMES[form.needIde]}…`;
    formSave.disabled = form.busy;
  } else {
    formSave.textContent = 'Save';
    formSave.disabled = form.busy || !formNameValid() || !PROJECT_IDE_NAMES[form.ide] || (!form.id && !form.token);
  }
  formFolderButton.disabled = form.busy;
  formRemove.textContent = form.removeArmed ? 'Click again to remove' : 'Remove';
}

function showFormError(code) {
  formError.textContent = PROJECT_FORM_ERRORS[code] || PROJECT_FORM_ERRORS.failed;
}

// The keyboard: data-needs-keyboard makes app.js ask main for it while the field has focus. A
// press asks right away too (the window doesn't take focus on a click), and the field is
// focused once the window has the keyboard.
formName.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  requestKeyboard('field');
  focusFieldWhenWindowFocused(formName); // app.js: one pending field, one handler
});

formName.addEventListener('input', () => {
  form.nameAutoFilled = false;
  formError.textContent = '';
  renderForm();
});

formFolderButton.addEventListener('click', () => {
  if (form.busy) return;
  form.busy = true;
  formError.textContent = '';
  renderForm();
  holdPanelOpen('projects-dialog');
  window.xeni
    .projectsPickFolder()
    .then((result) => {
      if (!result || result.cancelled) return;
      if (result.error) {
        showFormError(result.error);
        return;
      }
      if (typeof result.token !== 'string') return;
      form.token = result.token;
      formFolderPath.textContent = cutMiddle(typeof result.displayPath === 'string' ? result.displayPath : '', PROJECT_PREVIEW_PATH_CHARS);
      // Adding: name it after the folder unless a name was typed.
      if (!form.id && (formName.value.trim() === '' || form.nameAutoFilled) && typeof result.displayName === 'string') {
        formName.value = Array.from(result.displayName).slice(0, PROJECT_NAME_MAX).join('');
        form.nameAutoFilled = true;
      }
    })
    .catch(() => showFormError('failed'))
    .finally(() => {
      form.busy = false;
      releasePanelHold('projects-dialog');
      renderForm();
    });
});

formSave.addEventListener('click', () => {
  if (form.busy || formSave.disabled) return;
  if (form.needIde) {
    locateIde(form.needIde);
    return;
  }
  form.busy = true;
  formError.textContent = '';
  renderForm();
  window.xeni
    .projectsSave({ id: form.id, token: form.token, name: formName.value.trim(), ide: form.ide })
    .then((result) => {
      if (result && result.ok) {
        form.busy = false;
        closeProjectForm();
        return;
      }
      if (result && PROJECT_IDE_NAMES[result.needIdePath]) {
        form.needIde = result.needIdePath;
        return;
      }
      if (result && result.error === 'token-expired') form.token = null;
      showFormError(result && result.error);
    })
    .catch(() => showFormError('failed'))
    .finally(() => {
      form.busy = false;
      renderForm();
    });
});

function locateIde(type) {
  form.busy = true;
  formError.textContent = '';
  renderForm();
  holdPanelOpen('projects-dialog');
  window.xeni
    .projectsPickIde(type)
    .then((result) => {
      if (result && result.ok) {
        form.needIde = null; // Save is back
      } else if (result && result.error) {
        showFormError(result.error);
      }
    })
    .catch(() => showFormError('failed'))
    .finally(() => {
      form.busy = false;
      releasePanelHold('projects-dialog');
      renderForm();
    });
}

formCancel.addEventListener('click', () => closeProjectForm());

// Remove needs a second click within PROJECT_REMOVE_CONFIRM_MS.
function disarmRemove() {
  clearTimeout(form.removeTimer);
  form.removeTimer = null;
  form.removeArmed = false;
}

formRemove.addEventListener('click', () => {
  if (!form.id || form.busy) return;
  if (!form.removeArmed) {
    form.removeArmed = true;
    form.removeTimer = setTimeout(() => {
      disarmRemove();
      renderForm();
    }, PROJECT_REMOVE_CONFIRM_MS);
    renderForm();
    return;
  }
  disarmRemove();
  form.busy = true;
  renderForm();
  window.xeni
    .projectsRemove(form.id)
    .then((result) => {
      form.busy = false;
      if (result && result.ok) closeProjectForm();
      else showFormError(result && result.error);
    })
    .catch(() => showFormError('failed'))
    .finally(() => {
      form.busy = false;
      renderForm();
    });
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && projectsForm.classList.contains('open')) closeProjectForm();
});

// --- Launcher entry --------------------------------------------------------------------------------

function onProjectsLayerOpen() {
  projectsLayerOpen = true;
  setProjectsEditing(false);
  showEmptyHint();
  projectsGrid.schedule();
  // Folders are checked when the layer opens; the list comes back with them.
  window.xeni
    .projectsList()
    .then(acceptProjects)
    .catch(() => {});
}

function onProjectsLayerClose() {
  projectsLayerOpen = false;
  closeProjectForm();
  clearProjectMessage();
  hideProjectsPreview();
  setProjectsEditing(false);
}

registerFeature({
  id: 'projects',
  label: 'Projects',
  icon: PROJECTS_ICON,
  color: FEATURE_COLORS.projects,
  detail: () => {
    const count = projectsData.projects.length;
    return count ? `${count} project${count === 1 ? '' : 's'}` : 'No projects yet';
  },
  content: projectsContent,
  onOpen: onProjectsLayerOpen,
  onClose: onProjectsLayerClose,
});

rebuildProjectDots();
