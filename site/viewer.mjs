// SPDX-License-Identifier: BSD-3-Clause
// ABOUTME: Browser side of the uCentral schema reference: renders tree, field detail, search and version comparison.
// ABOUTME: State lives in the URL: ?v=<version>&doc=<config|state>[&compare=<older version>]#<dotted.field.path>.

import { buildTree, flatten, facts, search, diffSchemas, olderFirst } from './schema-model.mjs';

const DOCS = { config: 'Configuration', state: 'State' };
const $ = (selector) => document.querySelector(selector);

// Flattens nested child lists and drops null/false placeholders left by conditional rendering.
const present = (children) => children.flat(Infinity).filter((c) => c != null && c !== false);

function h(tag, attrs = {}, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs)) {
		if (key.startsWith('on'))
			el.addEventListener(key.slice(2), value);
		else if (value !== false && value != null)
			el.setAttribute(key, value === true ? '' : value);
	}
	el.append(...present(children));
	return el;
}

const showDetail = (...children) => $('#detail').replaceChildren(...present(children));

const params = new URLSearchParams(location.search);
const state = {
	versions: [],
	version: params.get('v'),
	compare: params.get('compare'),
	doc: DOCS[params.get('doc')] ? params.get('doc') : 'config',
	tree: null,
	byPath: new Map(),
	nodes: [],
};

const currentPath = () => decodeURIComponent(location.hash.slice(1));
const fieldHref = (path) => `#${encodeURIComponent(path).replaceAll('%2E', '.')}`;

function query(version, doc, compare) {
	const q = new URLSearchParams({ v: version, doc });
	if (compare && compare !== version)
		q.set('compare', compare);
	return `?${q}`;
}

const pageHref = (version, doc, compare = state.compare) => `${query(version, doc, compare)}${location.hash}`;
const fieldPage = (version, path) => `${query(version, state.doc)}${fieldHref(path)}`;

function versionLabel(v) {
	const commit = v.commit.slice(0, 7);
	return v.id === 'latest' ? `latest · ${commit} · ${v.date}` : `${v.id} · ${v.date}`;
}

async function load() {
	state.versions = await (await fetch('versions.json')).json();
	if (!state.versions.some((v) => v.id === state.version))
		state.version = state.versions[0].id;

	const select = $('#version');
	select.replaceChildren(...state.versions.map((v) =>
		h('option', { value: v.id, selected: v.id === state.version }, versionLabel(v))));
	select.addEventListener('change', () => { location.href = pageHref(select.value, state.doc); });

	if (!state.versions.some((v) => v.id === state.compare && v.id !== state.version))
		state.compare = null;
	const compare = $('#compare');
	compare.replaceChildren(h('option', { value: '' }, 'none'),
		...state.versions.filter((v) => v.id !== state.version).map((v) =>
			h('option', { value: v.id, selected: v.id === state.compare }, versionLabel(v))));
	compare.addEventListener('change', () => { location.href = query(state.version, state.doc, compare.value); });

	for (const link of document.querySelectorAll('[data-doc]')) {
		link.href = pageHref(state.version, link.dataset.doc);
		link.toggleAttribute('aria-current', link.dataset.doc === state.doc);
	}

	const schema = await (await fetch(`v/${state.version}/${state.doc}.json`)).json();
	state.tree = buildTree(schema);
	state.nodes = flatten(state.tree);
	state.byPath = new Map(state.nodes.map((n) => [n.path, n]));
	document.title = `${DOCS[state.doc]} · ${state.version} · uCentral Schema Reference`;

	renderTree();
	route();
	addEventListener('hashchange', route);

	const input = $('#search');
	input.addEventListener('input', () => (input.value.trim() ? renderSearch(input.value) : route()));
	addEventListener('keydown', (e) => {
		if (e.key === '/' && document.activeElement !== input) {
			e.preventDefault();
			input.focus();
		} else if (e.key === 'Escape' && document.activeElement === input) {
			input.value = '';
			route();
		}
	});
}

function treeItem(node) {
	const open = currentPath() === node.path || currentPath().startsWith(`${node.path}.`);
	const label = h('a', { href: fieldHref(node.path), 'data-path': node.path, class: node.variant ? 'variant' : null },
		node.key);
	if (!node.children.length)
		return h('li', {}, label);
	const details = h('details', { open },
		h('summary', {}, label));
	let filled = false;
	const fill = () => {
		if (filled || !details.open)
			return;
		filled = true;
		details.append(h('ul', {}, node.children.map(treeItem)));
	};
	details.addEventListener('toggle', fill);
	fill();
	return h('li', {}, details);
}

function renderTree() {
	$('#tree').replaceChildren(h('ul', {}, state.tree.children.map(treeItem)));
}

function revealInTree(path) {
	for (const el of document.querySelectorAll('#tree [aria-current]'))
		el.removeAttribute('aria-current');
	const prefixes = path.split('.').map((_, i, parts) => parts.slice(0, i + 1).join('.'));
	for (const prefix of prefixes) {
		const link = document.querySelector(`#tree a[data-path="${CSS.escape(prefix)}"]`);
		const details = link?.closest('details');
		if (details && prefix !== path && !details.open)
			details.open = true;
	}
	const link = document.querySelector(`#tree a[data-path="${CSS.escape(path)}"]`);
	if (link) {
		link.setAttribute('aria-current', 'true');
		link.scrollIntoView({ block: 'nearest' });
	}
}

function breadcrumb(path) {
	const parts = path ? path.split('.') : [];
	return h('nav', { class: 'crumbs', 'aria-label': 'Path' },
		h('a', { href: '#' }, DOCS[state.doc]),
		parts.map((part, i) => [h('span', {}, '.'), i === parts.length - 1
			? h('span', { class: 'here' }, part)
			: h('a', { href: fieldHref(parts.slice(0, i + 1).join('.')) }, part)]));
}

function factsTable(list) {
	if (!list.length)
		return null;
	return h('dl', { class: 'facts' }, list.map(([label, value]) => [h('dt', {}, label), h('dd', {}, h('code', {}, value))]));
}

function childrenTable(node) {
	if (!node.children.length)
		return null;
	const required = new Set(node.content.required ?? []);
	return h('section', {},
		h('h2', {}, node.children.some((c) => c.variant) ? 'Options and fields' : 'Fields'),
		h('table', { class: 'children' },
			h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Type'), h('th', {}, 'Description'))),
			h('tbody', {}, node.children.map((child) => h('tr', {},
				h('td', {}, h('a', { href: fieldHref(child.path), class: child.variant ? 'variant' : null }, child.key),
					required.has(child.key) ? h('span', { class: 'required', title: 'required' }, '*') : null),
				h('td', {}, h('code', {}, child.typeLabel)),
				h('td', {}, firstSentence(child.description)))))));
}

function firstSentence(text) {
	if (!text)
		return '';
	const match = text.match(/^.*?[.!?](\s|$)/s);
	return match ? match[0].trim() : text;
}

function renderMissing(path) {
	const parts = path.split('.');
	while (parts.length && !state.byPath.has(parts.join('.')))
		parts.pop();
	const nearest = parts.join('.');
	showDetail(
		breadcrumb(''),
		h('h1', {}, path),
		h('p', { class: 'notice' }, `This field does not exist in ${DOCS[state.doc].toLowerCase()} schema ${state.version}.`),
		h('p', {}, nearest ? ['Closest existing field: ', h('a', { href: fieldHref(nearest) }, nearest)] : ''));
}

function renderRoot() {
	const v = state.versions.find((x) => x.id === state.version);
	showDetail(
		h('h1', {}, `${DOCS[state.doc]} schema`),
		h('p', { class: 'meta' }, `${state.version} · schema commit `, h('code', {}, v.commit.slice(0, 12)), ` · ${v.date} · `,
			h('a', { href: `v/${state.version}/${state.doc}.json`, download: `ucentral-${state.doc}-${state.version}.json` },
				'download JSON schema')),
		state.tree.description ? h('p', {}, state.tree.description) : null,
		childrenTable(state.tree));
}

function renderNode(node) {
	const itemFacts = node.content !== node.schema ? facts(node.content) : [];
	showDetail(
		breadcrumb(node.path),
		h('h1', {}, node.key,
			h('button', { class: 'copy', title: 'Copy path', onclick: (e) => copyPath(e.currentTarget, node.path) }, 'copy path')),
		h('p', { class: 'meta' }, h('code', { class: 'type' }, node.typeLabel),
			node.ref ? h('span', { class: 'ref', title: 'Schema definition' }, node.ref) : null,
			node.recursive ? h('span', { class: 'ref' }, 'recursive, see parent') : null),
		node.description ? h('p', { class: 'description' }, node.description) : h('p', { class: 'muted' }, 'No description.'),
		factsTable(facts(node.schema)),
		itemFacts.length ? [h('h2', {}, 'Each item'), factsTable(itemFacts)] : null,
		childrenTable(node));
}

async function copyPath(button, path) {
	await navigator.clipboard.writeText(path);
	button.textContent = 'copied';
	setTimeout(() => { button.textContent = 'copy path'; }, 1200);
}

function renderSearch(query) {
	const hits = search(state.nodes, query);
	showDetail(
		h('h1', {}, `${hits.length} match${hits.length === 1 ? '' : 'es'}`),
		h('ol', { class: 'hits' }, hits.slice(0, 200).map((node) => h('li', {},
			h('a', { href: fieldHref(node.path), onclick: () => currentPath() === node.path && route() }, node.path),
			h('code', { class: 'type' }, node.typeLabel),
			h('p', {}, firstSentence(node.description))))));
}

let compareNodes = null;

async function loadCompareNodes() {
	compareNodes ??= fetch(`v/${state.compare}/${state.doc}.json`)
		.then((response) => response.json())
		.then((schema) => flatten(buildTree(schema)));
	return compareNodes;
}

const nodesOf = async (version) => (version === state.version ? state.nodes : loadCompareNodes());
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// One line of a diff block: kind is 'del', 'add' or 'ctx'.
function diffLine(kind, key, value) {
	const sign = { del: '-', add: '+', ctx: ' ' }[kind];
	return h('tr', { class: kind },
		h('td', { class: 'sign' }, sign),
		h('td', { class: 'key' }, key),
		h('td', { class: 'val' }, value ?? ''));
}

function diffBlock(path, href, status, lines) {
	return h('div', { class: 'diff' },
		h('div', { class: 'diff-head' }, h('a', { href }, path), h('span', { class: 'diff-status' }, status)),
		h('table', { class: 'diff-lines' }, h('tbody', {}, lines)));
}

// A whole branch that exists on one side only, listed field by field relative to its parent.
function branchBlock({ path, node, fields }, kind, version) {
	const parent = path.includes('.') ? path.slice(0, path.lastIndexOf('.') + 1) : '';
	const lines = [node, ...fields].map((n) => diffLine(kind, n.path.slice(parent.length), n.typeLabel));
	const status = `${kind === 'del' ? 'removed' : 'added'}${fields.length ? `, ${plural(fields.length, 'field')} below` : ''}`;
	return diffBlock(path, fieldPage(version, path), status, lines);
}

function changedBlock({ path, lines }, version) {
	return diffBlock(path, fieldPage(version, path), 'changed', lines.flatMap(([label, before, after]) =>
		before === after ? [diffLine('ctx', label, before)]
			: [before !== null ? diffLine('del', label, before) : null, after !== null ? diffLine('add', label, after) : null]));
}

function documentedBlock({ path, rows }, version) {
	return diffBlock(path, fieldPage(version, path), 'documentation', rows.flatMap(([label, before, after]) =>
		[before !== null ? diffLine('del', label, before) : null, after !== null ? diffLine('add', label, after) : null]));
}

async function renderCompare() {
	showDetail(h('p', { class: 'muted' }, `Loading ${state.compare}…`));
	const [older, newer] = olderFirst(state.versions.map((v) => v.id), state.compare, state.version);
	const diff = diffSchemas(await nodesOf(older), await nodesOf(newer));
	if (currentPath())
		return;

	const fieldCount = (entries) => entries.reduce((sum, e) => sum + 1 + e.fields.length, 0);
	const changedLines = (side) => diff.changed.reduce((sum, e) => sum + e.rows.filter((row) => row[side] !== null).length, 0);
	const additions = fieldCount(diff.added) + changedLines(2);
	const deletions = fieldCount(diff.removed) + changedLines(1);
	const section = (title, entries, block) =>
		(entries.length ? [h('h2', {}, `${title} (${entries.length})`), entries.map(block)] : null);
	const empty = !diff.added.length && !diff.removed.length && !diff.changed.length && !diff.documented.length;

	showDetail(
		h('h1', {}, `${DOCS[state.doc]}: ${older} → ${newer}`),
		h('p', { class: 'meta' },
			h('span', { class: 'stat-add' }, `+${additions}`), h('span', { class: 'stat-del' }, `−${deletions}`),
			`${plural(diff.removed.length, 'removed branch', 'removed branches')} · ${plural(diff.changed.length, 'changed field')} · ` +
			`${plural(diff.added.length, 'added branch', 'added branches')} · `,
			h('a', { href: query(state.version, state.doc) }, 'close comparison')),
		empty ? h('p', {}, 'No differences.') : null,
		section('Removed', diff.removed, (e) => branchBlock(e, 'del', older)),
		section('Changed', diff.changed, (e) => changedBlock(e, newer)),
		section('Added', diff.added, (e) => branchBlock(e, 'add', newer)),
		diff.documented.length ? h('details', { class: 'documented' },
			h('summary', {}, `Show ${plural(diff.documented.length, 'documentation change')} (descriptions and examples)`),
			diff.documented.map((e) => documentedBlock(e, newer))) : null);
}

function route() {
	const path = currentPath();
	$('#search').value = '';
	if (!path && state.compare)
		renderCompare();
	else if (!path)
		renderRoot();
	else if (state.byPath.has(path))
		renderNode(state.byPath.get(path));
	else
		renderMissing(path);
	revealInTree(path);
	$('#detail').scrollTop = 0;
}

load().catch((error) => {
	showDetail(h('p', { class: 'notice' }, `Could not load the schema: ${error.message}`));
	throw error;
});
