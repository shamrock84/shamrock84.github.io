// Files and screenshots on a task, for the Tasks card of all eight sites. Loaded
// from <head> by each page; the server half is api/_lib/taskfiles.mjs, through
// api/fam.js `resource=taskfile` whichever site is asking.
//
// The page keeps its own card. It calls init() once with how to read and change
// a task's files, puts a picker() in its add row and its edit form, attach()es
// each row, and calls send() after saving. Every call is `taskFiles?.`, so if
// this file doesn't load the card works as before, without attachments.
//
// Why the task is saved first and the file follows: a slow or failed upload must
// never cost the typed task. Until it lands, the row shows it uploading, and a
// failure stays there with Retry (in memory only: leaving the page drops it,
// hence the beforeunload warning).
//
// What is picked but not yet saved lives here, not in the card's DOM, because
// the cards are rebuilt under the reader by every save and refresh. For the same
// reason keepTyping() carries half-typed text from the old card to the new one:
// an upload finishing seconds later would otherwise wipe the next task.
//
// Screenshots over KEEP_IMAGE_BYTES are redrawn as a JPEG before sending; the
// server takes 3MB at most (MAX_FILE_BYTES, pinned equal by
// test-task-attachments.mjs). Anything the browser can't draw goes up as it is.

(function () {
	'use strict';

	var API_URL = 'https://shamrock84-github-io.vercel.app/api/fam';
	var MAX_FILES = 5;
	var MAX_FILE_BYTES = 3 * 1024 * 1024;
	var KEEP_IMAGE_BYTES = 1024 * 1024;
	var SHRINK_STEPS = [[2600, 0.85], [2000, 0.75], [1400, 0.7]];

	var opts = null;
	var drafts = {}; // picker key ('new' or a task id) -> { add: [File], removed: { fileId: true }, error, render }
	var uploads = {}; // task id -> [{ file, error }]

	function node(tag, cls, text) {
		var n = document.createElement(tag);
		if (cls) n.className = cls;
		if (text) n.textContent = text;
		return n;
	}
	function button(cls, text, label, onClick) {
		var b = node('button', cls, text);
		b.type = 'button';
		b.title = label;
		b.setAttribute('aria-label', label);
		// The click must not reach the row, nor myFFL's popover, which closes on a
		// click whose target has left it (a removed chip has).
		b.addEventListener('click', function (e) { e.stopPropagation(); onClick(b); });
		return b;
	}
	function sizeText(n) {
		return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
	}
	var isPicture = function (type) { return /^image\/(jpeg|png|webp|gif)$/.test(type); };
	var icon = function (type) { return /^image\//.test(type || '') ? '🖼 ' : '📄 '; };

	// ---- server ---------------------------------------------------------------
	function call(url, init) {
		init.headers = Object.assign({ Authorization: 'Bearer ' + opts.token() }, init.headers);
		return fetch(url, init).then(function (res) {
			if (res.ok) return res;
			return res.json().catch(function () { return {}; }).then(function (body) {
				throw new Error(res.status === 401 ? 'Log in again' : body.error || 'HTTP ' + res.status);
			});
		});
	}
	function post(body) {
		return call(API_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ resource: 'taskfile' }, body)) })
			.then(function (res) { return res.json(); });
	}
	function toBase64(blob) {
		return new Promise(function (resolve, reject) {
			var r = new FileReader();
			r.onload = function () { resolve(String(r.result).split(',')[1] || ''); };
			r.onerror = function () { reject(new Error('Couldn’t read the file')); };
			r.readAsDataURL(blob);
		});
	}
	// { blob, name, type } ready to send.
	function prepare(file) {
		var asIs = { blob: file, name: file.name || 'screenshot.png', type: file.type || 'application/octet-stream' };
		if (!/^image\//.test(file.type) || file.type === 'image/svg+xml' || (isPicture(file.type) && file.size <= KEEP_IMAGE_BYTES)) return Promise.resolve(asIs);
		if (file.type === 'image/gif' && file.size <= MAX_FILE_BYTES) return Promise.resolve(asIs); // redrawing would freeze it
		var url = URL.createObjectURL(file);
		var img = new Image();
		return new Promise(function (resolve, reject) { img.onload = resolve; img.onerror = reject; img.src = url; })
			.then(function () {
				function step(i) {
					var scale = Math.min(1, SHRINK_STEPS[i][0] / Math.max(img.naturalWidth, img.naturalHeight));
					var canvas = document.createElement('canvas');
					canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
					canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
					var ctx = canvas.getContext('2d');
					ctx.fillStyle = '#fff'; // JPEG has no transparency
					ctx.fillRect(0, 0, canvas.width, canvas.height);
					ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
					return new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', SHRINK_STEPS[i][1]); }).then(function (blob) {
						if (!blob) return asIs;
						if (blob.size > MAX_FILE_BYTES && i + 1 < SHRINK_STEPS.length) return step(i + 1);
						return { blob: blob, name: asIs.name.replace(/\.[^.]*$/, '') + '.jpg', type: 'image/jpeg' };
					});
				}
				return step(0);
			})
			.catch(function () { return asIs; })
			.then(function (out) { URL.revokeObjectURL(url); return out; });
	}

	// ---- uploads --------------------------------------------------------------
	function upload(taskId, item) {
		item.error = '';
		item.busy = true;
		renderRows(taskId);
		return prepare(item.file).then(function (p) {
			if (p.blob.size > MAX_FILE_BYTES) throw new Error(sizeText(p.blob.size) + ' is over the ' + sizeText(MAX_FILE_BYTES) + ' limit');
			return toBase64(p.blob).then(function (data) { return post({ name: p.name, type: p.type, data: data }); });
		}).then(function (body) {
			dropUpload(taskId, item);
			var files = opts.files(taskId);
			// The task was deleted or completed, or the chip dismissed, while this was on its way.
			if (!files || item.dismissed) { post({ remove: body.file.id }).catch(function () {}); return; }
			opts.update(taskId, files.concat(body.file));
		}).catch(function (err) {
			item.error = err.message || 'Upload failed';
		}).then(function () {
			item.busy = false;
			renderRows(taskId);
		});
	}
	function dropUpload(taskId, item) {
		uploads[taskId] = (uploads[taskId] || []).filter(function (u) { return u !== item; });
	}
	function busy() {
		return Object.keys(uploads).some(function (id) { return uploads[id].length; });
	}

	// ---- a row's attachments ---------------------------------------------------
	function fillRow(box) {
		var taskId = box.dataset.task;
		var files = opts.files(taskId);
		// Completed: a failed upload goes too; one still on its way is removed when it lands.
		if (!files) { files = []; uploads[taskId] = []; }
		var pending = uploads[taskId] || [];
		box.textContent = '';
		files.forEach(function (f) {
			box.appendChild(button('tf-chip', icon(f.type) + f.name, 'Open ' + f.name + ' (' + sizeText(f.size) + ')', function (b) { view(f, b); }));
		});
		pending.forEach(function (u) {
			var chip = node('span', 'tf-chip' + (u.error ? ' tf-failed' : ''), (u.error ? '⚠ ' : icon(u.file.type)) + (u.file.name || 'screenshot') + (u.error ? ': ' + u.error : ' · uploading…'));
			if (u.error) chip.appendChild(button('tf-x', '↻', 'Retry upload', function () { upload(taskId, u); }));
			chip.appendChild(button('tf-x', '✕', 'Don’t attach', function () { u.dismissed = true; dropUpload(taskId, u); renderRows(taskId); }));
			box.appendChild(chip);
		});
		var any = files.length + pending.length > 0;
		box.hidden = !any;
		if (box.parentElement) box.parentElement.classList.toggle('tf-has', any);
	}
	function renderRows(taskId) {
		document.querySelectorAll('.tf-files').forEach(function (box) { if (box.dataset.task === taskId) fillRow(box); });
	}
	function attach(row, taskId) {
		var box = node('div', 'tf-files');
		box.dataset.task = taskId;
		row.appendChild(box);
		fillRow(box);
	}

	// ---- picking ---------------------------------------------------------------
	function draftFor(key) {
		return drafts[key] || (drafts[key] = { add: [], removed: {}, error: '', render: function () {} });
	}
	// { button, list } for an add row (`existing` empty) or an edit form. A
	// screenshot pasted into `textInput` is picked up too.
	function picker(key, existing, textInput) {
		var draft = draftFor(key);
		var input = node('input');
		input.type = 'file';
		input.multiple = true;
		input.hidden = true;
		var list = node('div', 'tf-files tf-picked');
		var attachBtn = button('tf-attach', '📎', 'Attach a file or screenshot', function (b) {
			b.focus(); // Safari doesn't on a click, and myFFL's popover stays open only with focus inside it
			input.click();
		});
		// Beside the button and in the page, so its click counts as inside a popover.
		input.addEventListener('click', function (e) { e.stopPropagation(); });
		var wrap = node('span', 'tf-attach-wrap');
		wrap.append(attachBtn, input);
		function add(files) {
			var kept = existing.filter(function (f) { return !draft.removed[f.id]; }).length;
			var room = MAX_FILES - kept - draft.add.length;
			draft.error = files.length > room ? 'Up to ' + MAX_FILES + ' files a task.' : '';
			draft.add = draft.add.concat(files.slice(0, Math.max(0, room)));
			draft.render();
		}
		input.addEventListener('change', function () { add([].slice.call(input.files)); input.value = ''; });
		if (textInput) {
			textInput.addEventListener('paste', function (e) {
				var files = e.clipboardData ? [].slice.call(e.clipboardData.files) : [];
				// Copied from a document, text comes with a picture of itself: take the text.
				if (!files.length || e.clipboardData.getData('text/plain')) return;
				e.preventDefault();
				add(files);
			});
		}
		// Replaced by each rebuild of the card, so a file chosen while the old card
		// was up still shows on the new one.
		draft.render = function () {
			list.textContent = '';
			existing.forEach(function (f) {
				if (draft.removed[f.id]) return;
				var chip = node('span', 'tf-chip', icon(f.type) + f.name);
				chip.appendChild(button('tf-x', '✕', 'Remove ' + f.name, function () { draft.removed[f.id] = true; draft.error = ''; draft.render(); }));
				list.appendChild(chip);
			});
			draft.add.forEach(function (file) {
				var chip = node('span', 'tf-chip', icon(file.type) + (file.name || 'screenshot') + ' · ' + sizeText(file.size));
				chip.appendChild(button('tf-x', '✕', 'Don’t attach', function () { draft.add = draft.add.filter(function (f) { return f !== file; }); draft.error = ''; draft.render(); }));
				list.appendChild(chip);
			});
			if (draft.error) list.appendChild(node('span', 'tf-error', draft.error));
			list.hidden = !list.childNodes.length;
		};
		draft.render();
		return { button: wrap, list: list };
	}
	// What the edit form took off, as an update for the task: {} if nothing, since
	// leaving `files` out is what tells the server "unchanged".
	function removals(key) {
		var gone = draftFor(key).removed;
		if (!Object.keys(gone).length) return {};
		return { files: (opts.files(key) || []).filter(function (f) { return !gone[f.id]; }) };
	}
	// Uploads what was picked under `key` to a task that now exists, one at a time.
	function send(key, taskId) {
		var files = draftFor(key).add;
		delete drafts[key];
		var items = files.map(function (file) { return { file: file, error: '' }; });
		uploads[taskId] = (uploads[taskId] || []).concat(items);
		renderRows(taskId);
		return items.reduce(function (chain, item) {
			return chain.then(function () { return item.dismissed ? null : upload(taskId, item); });
		}, Promise.resolve());
	}

	// ---- viewer ----------------------------------------------------------------
	function view(file, opener) {
		var url = '';
		var overlay = node('div', 'tf-viewer');
		overlay.setAttribute('role', 'dialog');
		overlay.setAttribute('aria-modal', 'true');
		overlay.setAttribute('aria-label', file.name);
		var body = node('div', 'tf-viewer-body', 'Loading…');
		var bar = node('div', 'tf-viewer-bar');
		bar.appendChild(node('span', '', file.name + ' · ' + sizeText(file.size)));
		function close() {
			if (url) URL.revokeObjectURL(url);
			document.removeEventListener('keydown', key, true);
			overlay.remove();
			if (opener.isConnected) opener.focus();
		}
		function key(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
		var closeBtn = button('tf-viewer-close', '×', 'Close', close);
		overlay.append(closeBtn, body, bar);
		overlay.addEventListener('click', function (e) { if (e.target === overlay || e.target === body) close(); });
		document.addEventListener('keydown', key, true);
		document.body.appendChild(overlay);
		closeBtn.focus();
		call(API_URL + '?resource=taskfile&id=' + encodeURIComponent(file.id), { cache: 'no-store' }).then(function (res) { return res.blob(); }).then(function (blob) {
			if (!overlay.isConnected) return;
			url = URL.createObjectURL(blob);
			body.textContent = '';
			if (isPicture(file.type)) {
				var img = node('img');
				img.alt = file.name;
				img.src = url;
				body.appendChild(img);
			} else {
				body.textContent = 'No preview for this kind of file.';
			}
			// Never opened in place: an HTML file would run as this site.
			var link = node('a', '', 'Download');
			link.href = url;
			link.download = file.name;
			bar.appendChild(link);
		}).catch(function (err) { body.textContent = 'Couldn’t open it: ' + err.message; });
	}

	// ---- keeping what is being typed across a rebuild ----------------------------
	// Call with the old card still in the page and the new one built; the returned
	// function, called once the new one is in, puts the focus back.
	function keepTyping(oldCard, newCard) {
		var restore = null;
		['.task-add-row', '.task-row.editing'].forEach(function (sel) {
			var from = oldCard.querySelector(sel), to = newCard.querySelector(sel);
			if (!from || !to || from.dataset.task !== to.dataset.task) return;
			var a = from.querySelectorAll('.task-input'), b = to.querySelectorAll('.task-input');
			a.forEach(function (input, i) {
				if (!b[i]) return;
				if (b[i].value !== input.value) {
					b[i].value = input.value;
					// For the character counter. Not on the category (the second field),
					// where it would open the suggestion list.
					if (i === 0) b[i].dispatchEvent(new Event('input'));
				}
				if (document.activeElement === input) {
					var start = input.selectionStart, end = input.selectionEnd;
					restore = function () { b[i].focus(); b[i].setSelectionRange(start, end); };
				}
			});
		});
		return function () { if (restore) restore(); };
	}

	var css = [
		'.tf-attach { font: inherit; font-size: 0.95rem; line-height: 1; padding: 0.4rem 0.5rem; border: 1px solid var(--border); border-radius: 6px; background: var(--chip-bg); color: var(--accent); cursor: pointer; flex-shrink: 0; }',
		// Room for the 📎 on a phone, where Cancel would otherwise wrap alone.
		'.task-row.editing .suggest-wrap { flex: 1 1 8rem; min-width: 0; }',
		'.tf-attach-wrap { flex-shrink: 0; }',
		'.tf-files { display: flex; flex-wrap: wrap; gap: 0.35rem; min-width: 0; }',
		'.tf-files[hidden] { display: none; }',
		'.tf-picked { flex: 1 1 100%; }',
		'.tf-has { flex-wrap: wrap; }',
		'.tf-has > .tf-files { flex: 1 1 100%; padding-left: 1.6rem; }',
		'.tf-chip { font: inherit; font-size: 0.78rem; line-height: 1.3; display: inline-flex; align-items: center; gap: 0.35rem; max-width: 100%; padding: 0.2rem 0.5rem; border: 1px solid var(--border); border-radius: 6px; background: var(--chip-bg); color: var(--text); overflow-wrap: anywhere; text-align: left; }',
		'button.tf-chip { cursor: pointer; color: var(--accent); }',
		'.tf-failed, .tf-error { color: var(--ir-text); }',
		'.tf-error { font-size: 0.78rem; align-self: center; }',
		'.tf-x { font: inherit; line-height: 1; padding: 0.15rem 0.25rem; border: 0; background: none; color: inherit; cursor: pointer; flex-shrink: 0; }',
		'.tf-attach:focus-visible, .tf-chip:focus-visible, .tf-x:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }',
		'.tf-viewer { position: fixed; inset: 0; z-index: 10000; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.6rem; padding: 3rem 1rem 1rem; background: rgba(0, 0, 0, 0.88); color: #fff; }',
		'.tf-viewer-body { flex: 1; min-height: 0; width: 100%; display: flex; align-items: center; justify-content: center; }',
		'.tf-viewer-body img { max-width: 100%; max-height: 100%; object-fit: contain; }',
		'.tf-viewer-bar { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.3rem 1rem; font-size: 0.85rem; overflow-wrap: anywhere; }',
		'.tf-viewer-bar a { color: #fff; }',
		'.tf-viewer-close { position: absolute; top: 0.4rem; right: 0.8rem; border: 0; background: none; color: #fff; font-size: 2rem; line-height: 1; cursor: pointer; }',
	].join('\n');

	window.TaskFiles = {
		// { token(): string, files(taskId): list, or undefined if there is no such
		// open task (completing one deletes its attachments), update(taskId, files): save the new list }
		init: function (o) {
			opts = o;
			document.head.appendChild(node('style', '', css));
			window.addEventListener('beforeunload', function (e) { if (busy()) { e.preventDefault(); e.returnValue = ''; } });
		},
		picker: picker,
		clear: function (key) { delete drafts[key]; },
		removals: removals,
		send: send,
		attach: attach,
		keepTyping: keepTyping,
	};
})();
