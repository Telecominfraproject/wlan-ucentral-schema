// SPDX-License-Identifier: BSD-3-Clause
// ABOUTME: Turns a uCentral JSON schema into a tree of documented fields addressed by dotted paths.
// ABOUTME: Resolves $ref, merges allOf, makes oneOf/anyOf options children, searches fields and compares versions.

const FACTS = [
	['default', 'Default', (v) => JSON.stringify(v)],
	['const', 'Constant', (v) => JSON.stringify(v)],
	['enum', 'Allowed values', (v) => v.map((x) => JSON.stringify(x)).join(', ')],
	['minimum', 'Minimum', String],
	['maximum', 'Maximum', String],
	['minLength', 'Min length', String],
	['maxLength', 'Max length', String],
	['minItems', 'Min items', String],
	['maxItems', 'Max items', String],
	['pattern', 'Pattern', String],
	['required', 'Required', (v) => v.join(', ')],
];

function pointer(root, ref) {
	if (!ref.startsWith('#/'))
		throw new Error(`unsupported $ref ${ref}`);
	return ref.slice(2).split('/')
		.map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
		.reduce((node, part) => node[part], root);
}

const refName = (ref) => ref.split('/').pop();

// Follows $ref chains and merges allOf parts. Returns the expanded schema,
// the $defs names followed, and whether a name already on `stack` was reached.
function expand(root, schema, stack = []) {
	const refs = [];
	while (schema.$ref) {
		const name = refName(schema.$ref);
		if (stack.includes(name) || refs.includes(name))
			return { schema: pointer(root, schema.$ref), refs: [...refs, name], recursive: true };
		refs.push(name);
		const { $ref, ...siblings } = schema;
		schema = { ...pointer(root, $ref), ...siblings };
	}
	if (schema.allOf) {
		const { allOf, ...merged } = schema;
		for (const part of allOf) {
			const sub = expand(root, part, [...stack, ...refs]).schema;
			merged.properties = { ...merged.properties, ...sub.properties };
			for (const key of ['type', 'oneOf', 'anyOf', 'description', 'required'])
				if (merged[key] === undefined && sub[key] !== undefined)
					merged[key] = sub[key];
		}
		schema = merged;
	}
	return { schema, refs, recursive: false };
}

function optionLabels(options, resolve) {
	const seen = new Map();
	return options.map((option) => {
		const base = option.$ref ? refName(option.$ref).split('.').pop() : typeLabel(option, resolve);
		const count = (seen.get(base) ?? 0) + 1;
		seen.set(base, count);
		return count === 1 ? base : `${base}-${count}`;
	});
}

export function typeLabel(schema, resolve = (s) => s) {
	const s = resolve(schema);
	const choice = s.oneOf ? ['one of', s.oneOf] : s.anyOf ? ['any of', s.anyOf] : null;
	if (choice && !s.type)
		return `${choice[0]}: ${optionLabels(choice[1], resolve).join(' | ')}`;

	let types = [].concat(s.type ?? []);
	if (!types.length)
		types = s.properties || s.patternProperties ? ['object']
			: s.const !== undefined ? ['const']
			: s.enum ? ['enum']
			: ['any'];
	if (types.length === 1 && types[0] === 'array')
		return s.items ? `array of ${typeLabel(s.items, resolve)}` : 'array';
	const label = types.join(' | ');
	return s.format ? `${label} (${s.format})` : label;
}

export function facts(schema) {
	const list = FACTS
		.filter(([key]) => schema[key] !== undefined)
		.map(([key, label, format]) => [label, format(schema[key])]);
	const examples = [...(schema.examples ?? []), ...(schema.example !== undefined ? [schema.example] : [])];
	if (examples.length)
		list.push(['Examples', examples.map((x) => JSON.stringify(x)).join(', ')]);
	return list;
}

function makeNode(root, key, path, raw, stack) {
	const resolve = (s) => expand(root, s).schema;
	const outer = expand(root, raw, stack);
	const node = {
		key,
		path,
		schema: outer.schema,
		content: outer.schema,
		ref: outer.refs.at(-1) ?? null,
		description: outer.schema.description ?? null,
		typeLabel: typeLabel(outer.schema, resolve),
		recursive: outer.recursive,
		children: [],
	};
	let seen = [...stack, ...outer.refs];
	let recursive = outer.recursive;
	while (!recursive && node.content.type === 'array' && node.content.items) {
		const inner = expand(root, node.content.items, seen);
		node.content = inner.schema;
		node.description ??= inner.schema.description ?? null;
		seen = [...seen, ...inner.refs];
		recursive = inner.recursive;
	}
	node.recursive = recursive;
	if (!recursive)
		node.children = childrenOf(root, path, node.content, seen);
	return node;
}

function childrenOf(root, path, schema, stack) {
	const join = (key) => (path ? `${path}.${key}` : key);
	const children = [];
	for (const [name, sub] of Object.entries(schema.properties ?? {}))
		children.push(makeNode(root, name, join(name), sub, stack));
	for (const [pattern, sub] of Object.entries(schema.patternProperties ?? {}))
		children.push(makeNode(root, `{${pattern}}`, join(`{${pattern}}`), sub, stack));
	const options = schema.oneOf ?? schema.anyOf ?? [];
	optionLabels(options, (s) => expand(root, s).schema).forEach((label, i) => {
		const key = `(${label})`;
		children.push({ ...makeNode(root, key, join(key), options[i], stack), variant: true });
	});
	return children;
}

export function buildTree(root) {
	return { key: '', path: '', schema: root, content: root, description: root.description ?? null,
		children: childrenOf(root, '', root, []) };
}

export function flatten(tree) {
	return tree.children.flatMap((child) => [child, ...flatten(child)]);
}

export function search(nodes, query) {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (!terms.length)
		return [];
	const inPath = [];
	const inText = [];
	for (const node of nodes) {
		const path = node.path.toLowerCase();
		const text = `${path} ${(node.description ?? '').toLowerCase()}`;
		if (terms.every((t) => path.includes(t)))
			inPath.push(node);
		else if (terms.every((t) => text.includes(t)))
			inText.push(node);
	}
	return [...inPath, ...inText];
}

// Type and constraints of a field as label -> display value; array item constraints get their own labels.
function propertyRows(node) {
	const rows = new Map([['Type', node.typeLabel]]);
	for (const [label, value] of facts(node.schema))
		rows.set(label, value);
	if (node.content !== node.schema)
		for (const [label, value] of facts(node.content))
			rows.set(`Each item: ${label}`, value);
	return rows;
}

// Nodes in the list whose parent branch is not itself in the list, each with the listed fields below it.
function topmost(nodes) {
	const all = nodes.map((n) => n.path);
	return nodes
		.filter((n) => !all.some((p) => n.path.startsWith(`${p}.`)))
		.map((n) => ({ path: n.path, node: n, fields: nodes.filter((f) => f.path.startsWith(`${n.path}.`)) }));
}

// Returns [older, newer] for two version ids, given all ids ordered newest first.
export function olderFirst(ids, a, b) {
	return ids.indexOf(a) > ids.indexOf(b) ? [a, b] : [b, a];
}

// Examples illustrate a field without changing which configurations are valid.
const isDocumentation = (label) => label === 'Examples' || label === 'Each item: Examples';

// Fields present in both versions go to `changed` when any constraint differs, or to
// `documented` when only their description or examples differ.
export function diffSchemas(beforeNodes, afterNodes) {
	const before = new Map(beforeNodes.map((n) => [n.path, n]));
	const after = new Map(afterNodes.map((n) => [n.path, n]));
	const changed = [];
	const documented = [];
	for (const node of afterNodes) {
		const old = before.get(node.path);
		if (!old)
			continue;
		const a = propertyRows(old);
		const b = propertyRows(node);
		const lines = [...new Set([...a.keys(), ...b.keys()])]
			.map((label) => [label, a.get(label) ?? null, b.get(label) ?? null]);
		const rows = lines.filter(([, x, y]) => x !== y);
		if (rows.some(([label]) => !isDocumentation(label))) {
			changed.push({ path: node.path, rows, lines });
			continue;
		}
		const description = [['Description', old.description ?? null, node.description ?? null]]
			.filter(([, x, y]) => x !== y);
		if (description.length || rows.length)
			documented.push({ path: node.path, rows: [...description, ...rows] });
	}
	return {
		added: topmost(afterNodes.filter((n) => !before.has(n.path))),
		removed: topmost(beforeNodes.filter((n) => !after.has(n.path))),
		changed,
		documented,
	};
}
