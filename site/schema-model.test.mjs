// SPDX-License-Identifier: BSD-3-Clause
// ABOUTME: Tests for schema-model.mjs against small schemas and the real uCentral config and state schemas.
// ABOUTME: Run with: node --test 'site/*.test.mjs'

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTree, flatten, typeLabel, facts, search, diffSchemas, olderFirst } from './schema-model.mjs';

const repoFile = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url)));
const repoFileAt = (commit, name) => JSON.parse(execFileSync('git', ['show', `${commit}:${name}`],
	{ cwd: fileURLToPath(new URL('..', import.meta.url)), maxBuffer: 1 << 24 }));
const paths = (tree) => flatten(tree).map((n) => n.path);
const fields = (properties) => flatten(buildTree({ type: 'object', properties }));

test('properties become children with dotted paths', () => {
	const tree = buildTree({
		type: 'object',
		properties: { unit: { type: 'object', properties: { name: { type: 'string', description: 'Unit name' } } } },
	});
	assert.deepEqual(paths(tree), ['unit', 'unit.name']);
	assert.equal(flatten(tree)[1].description, 'Unit name');
});

test('$ref into $defs is resolved and its name recorded', () => {
	const tree = buildTree({
		type: 'object',
		properties: { unit: { $ref: '#/$defs/unit' } },
		$defs: { unit: { type: 'object', description: 'The unit', properties: { name: { type: 'string' } } } },
	});
	const [unit] = flatten(tree);
	assert.equal(unit.ref, 'unit');
	assert.equal(unit.description, 'The unit');
	assert.deepEqual(paths(tree), ['unit', 'unit.name']);
});

test('array items are transparent: their properties hang off the array', () => {
	const tree = buildTree({
		type: 'object',
		properties: {
			interfaces: { type: 'array', items: { $ref: '#/$defs/interface' } },
		},
		$defs: { interface: { type: 'object', description: 'An interface', properties: { role: { type: 'string' } } } },
	});
	const [interfaces] = flatten(tree);
	assert.equal(interfaces.typeLabel, 'array of object');
	assert.equal(interfaces.description, 'An interface');
	assert.deepEqual(paths(tree), ['interfaces', 'interfaces.role']);
});

test('allOf parts are merged', () => {
	const tree = buildTree({
		type: 'object',
		properties: {
			captive: { allOf: [{ $ref: '#/$defs/a' }, { type: 'object', properties: { b: { type: 'integer' } } }] },
		},
		$defs: { a: { type: 'object', properties: { a: { type: 'string' } } } },
	});
	assert.deepEqual(paths(tree), ['captive', 'captive.a', 'captive.b']);
});

test('oneOf and anyOf options become labelled variant children', () => {
	const tree = buildTree({
		type: 'object',
		properties: {
			tunnel: { oneOf: [{ $ref: '#/$defs/tunnel.mesh' }, { $ref: '#/$defs/tunnel.gre' }] },
			roaming: { anyOf: [{ type: 'object', properties: { x: { type: 'string' } } }, { type: 'boolean' }] },
		},
		$defs: {
			'tunnel.mesh': { type: 'object', properties: { proto: { const: 'mesh' } } },
			'tunnel.gre': { type: 'object', properties: { proto: { const: 'gre' } } },
		},
	});
	assert.deepEqual(paths(tree), [
		'tunnel', 'tunnel.(mesh)', 'tunnel.(mesh).proto', 'tunnel.(gre)', 'tunnel.(gre).proto',
		'roaming', 'roaming.(object)', 'roaming.(object).x', 'roaming.(boolean)',
	]);
	const tunnel = flatten(tree)[0];
	assert.equal(tunnel.typeLabel, 'one of: mesh | gre');
	assert.equal(flatten(tree)[5].typeLabel, 'any of: object | boolean');
});

test('duplicate variant labels are numbered', () => {
	const tree = buildTree({
		type: 'object',
		properties: { realms: { anyOf: [{ type: 'object' }, { type: 'object' }] } },
	});
	assert.deepEqual(paths(tree), ['realms', 'realms.(object)', 'realms.(object-2)']);
});

test('patternProperties become a child keyed by the pattern', () => {
	const tree = buildTree({
		type: 'object',
		properties: { enc: { type: 'object', patternProperties: { '.+': { type: 'string' } } } },
	});
	assert.deepEqual(paths(tree), ['enc', 'enc.{.+}']);
});

test('recursive $ref stops instead of looping', () => {
	const tree = buildTree({
		type: 'object',
		properties: { node: { $ref: '#/$defs/node' } },
		$defs: { node: { type: 'object', properties: { child: { $ref: '#/$defs/node' } } } },
	});
	assert.deepEqual(paths(tree), ['node', 'node.child']);
	assert.equal(flatten(tree)[1].recursive, true);
});

test('typeLabel covers formats, type lists and nested arrays', () => {
	assert.equal(typeLabel({ type: 'string', format: 'ipv4' }), 'string (ipv4)');
	assert.equal(typeLabel({ type: ['integer', 'string'] }), 'integer | string');
	assert.equal(typeLabel({ type: 'array', items: { type: 'array', items: { type: 'integer' } } }), 'array of array of integer');
	assert.equal(typeLabel({ type: 'array' }), 'array');
	assert.equal(typeLabel({ const: 'auto' }), 'const');
});

test('facts lists constraints in a fixed order and skips absent ones', () => {
	assert.deepEqual(facts({
		type: 'integer', default: 1500, minimum: 1280, maximum: 1500, examples: [1400], enum: [1280, 1500],
	}), [
		['Default', '1500'],
		['Allowed values', '1280, 1500'],
		['Minimum', '1280'],
		['Maximum', '1500'],
		['Examples', '1400'],
	]);
	assert.deepEqual(facts({ type: 'string', pattern: '^a$', const: 'x', example: 'y', required: ['a', 'b'] }), [
		['Constant', '"x"'],
		['Pattern', '^a$'],
		['Required', 'a, b'],
		['Examples', '"y"'],
	]);
	assert.deepEqual(facts({ type: 'string' }), []);
});

test('search matches every term against path and description, path hits first', () => {
	const nodes = flatten(buildTree({
		type: 'object',
		properties: {
			mtu: { type: 'integer', description: 'Size of frames' },
			vlan: { type: 'object', description: 'Tagging', properties: { id: { type: 'integer', description: 'VLAN mtu tag' } } },
		},
	}));
	assert.deepEqual(search(nodes, 'mtu').map((n) => n.path), ['mtu', 'vlan.id']);
	assert.deepEqual(search(nodes, 'vlan tag').map((n) => n.path), ['vlan', 'vlan.id']);
	assert.deepEqual(search(nodes, '  '), []);
});

for (const file of ['ucentral.schema.pretty.json', 'ucentral.state.pretty.json']) {
	test(`real ${file}: every path is unique and every node has a type label`, () => {
		const nodes = flatten(buildTree(repoFile(file)));
		const all = nodes.map((n) => n.path);
		assert.ok(nodes.length > 100, `only ${nodes.length} nodes`);
		assert.equal(new Set(all).size, all.length);
		assert.deepEqual(nodes.filter((n) => !n.typeLabel).map((n) => n.path), []);
	});
}

test('real config schema: deep SSID encryption path exists with its enum', () => {
	const nodes = flatten(buildTree(repoFile('ucentral.schema.pretty.json')));
	const proto = nodes.find((n) => n.path === 'interfaces.ssids.encryption.proto');
	assert.ok(proto, 'interfaces.ssids.encryption.proto missing');
	assert.ok(facts(proto.schema).some(([label]) => label === 'Allowed values'));
});

test('diff reports added and removed fields once, at the top of each new or dropped branch', () => {
	const before = fields({
		mdns: { type: 'object', properties: { enable: { type: 'boolean' } } },
		mtu: { type: 'integer' },
	});
	const after = fields({
		mtu: { type: 'integer' },
		wireguard: { type: 'object', properties: { key: { type: 'string' }, peers: { type: 'array', items: { type: 'object', properties: { ip: { type: 'string' } } } } } },
	});
	const diff = diffSchemas(before, after);
	assert.deepEqual(diff.added.map((e) => [e.path, e.node.typeLabel, e.fields.map((f) => [f.path, f.typeLabel])]), [
		['wireguard', 'object', [['wireguard.key', 'string'], ['wireguard.peers', 'array of object'], ['wireguard.peers.ip', 'string']]],
	]);
	assert.deepEqual(diff.removed.map((e) => [e.path, e.fields.map((f) => f.path)]), [['mdns', ['mdns.enable']]]);
	assert.deepEqual(diff.changed, []);
	assert.deepEqual(diff.documented, []);
});

test('diff lists each changed property with before and after values', () => {
	const before = fields({
		port: { type: 'object' },
		interval: { type: 'integer', default: 60, minimum: 60, maximum: 600 },
	});
	const after = fields({
		port: { type: 'array', items: { type: 'object' } },
		interval: { type: 'integer', minimum: 60, maximum: 900 },
	});
	assert.deepEqual(diffSchemas(before, after).changed.map((e) => [e.path, e.rows]), [
		['port', [['Type', 'object', 'array of object']]],
		['interval', [['Default', '60', null], ['Maximum', '600', '900']]],
	]);
});

test('diff keeps every property of a changed field in order, unchanged ones included', () => {
	const before = fields({ interval: { type: 'integer', default: 60, minimum: 60, maximum: 600 } });
	const after = fields({ interval: { type: 'integer', minimum: 60, maximum: 900 } });
	assert.deepEqual(diffSchemas(before, after).changed[0].lines, [
		['Type', 'integer', 'integer'],
		['Default', '60', null],
		['Minimum', '60', '60'],
		['Maximum', '600', '900'],
	]);
});

test('olderFirst orders two versions from a newest-first list, whichever way they are given', () => {
	const ids = ['latest', 'v5.2.0', 'v4.2.0', 'v3.0.0'];
	assert.deepEqual(olderFirst(ids, 'v5.2.0', 'v4.2.0'), ['v4.2.0', 'v5.2.0']);
	assert.deepEqual(olderFirst(ids, 'v4.2.0', 'v5.2.0'), ['v4.2.0', 'v5.2.0']);
	assert.deepEqual(olderFirst(ids, 'latest', 'v3.0.0'), ['v3.0.0', 'latest']);
});

test('diff compares array item constraints separately from the array itself', () => {
	const before = fields({ services: { type: 'array', items: { type: 'string', enum: ['ssh'] } } });
	const after = fields({ services: { type: 'array', items: { type: 'string', enum: ['ssh', 'lldp'] } } });
	assert.deepEqual(diffSchemas(before, after).changed.map((e) => e.rows), [
		[['Each item: Allowed values', '"ssh"', '"ssh", "lldp"']],
	]);
});

test('diff keeps description-only edits apart from real changes', () => {
	const before = fields({ mtu: { type: 'integer', description: 'Size of frames' } });
	const after = fields({ mtu: { type: 'integer', description: 'Maximum frame size' } });
	const diff = diffSchemas(before, after);
	assert.deepEqual(diff.changed, []);
	assert.deepEqual(diff.documented.map((e) => [e.path, e.rows]),
		[['mtu', [['Description', 'Size of frames', 'Maximum frame size']]]]);
});

test('diff treats example-only edits as documentation, not changes', () => {
	const before = fields({ offline: { type: 'integer' }, fqdn: { type: 'array', items: { type: 'string' } } });
	const after = fields({
		offline: { type: 'integer', examples: [3600] },
		fqdn: { type: 'array', items: { type: 'string', examples: ['a.com'] } },
	});
	const diff = diffSchemas(before, after);
	assert.deepEqual(diff.changed, []);
	assert.deepEqual(diff.documented.map((e) => [e.path, e.rows]), [
		['offline', [['Examples', null, '3600']]],
		['fqdn', [['Each item: Examples', null, '"a.com"']]],
	]);
});

test('diff keeps a field with a real change under changed even when its examples also changed', () => {
	const before = fields({ interval: { type: 'integer', default: 60, description: 'old' } });
	const after = fields({ interval: { type: 'integer', examples: [90], description: 'new' } });
	const diff = diffSchemas(before, after);
	assert.deepEqual(diff.changed.map((e) => [e.path, e.rows]), [
		['interval', [['Default', '60', null], ['Examples', null, '90']]],
	]);
	assert.deepEqual(diff.documented, []);
});

test('diff of a version with itself is empty', () => {
	const nodes = flatten(buildTree(repoFile('ucentral.schema.pretty.json')));
	assert.deepEqual(diffSchemas(nodes, nodes), { added: [], removed: [], changed: [], documented: [] });
});

test('real config schema v4.2.0 to v5.2.0: wireguard added, rtty removed, port-mirror became a list', () => {
	const load = (commit) => flatten(buildTree(repoFileAt(commit, 'ucentral.schema.pretty.json')));
	const diff = diffSchemas(load('fe99160a5f33'), load('f4fff6fb667a'));
	assert.ok(diff.added.some((e) => e.path === 'services.wireguard'));
	assert.ok(diff.removed.some((e) => e.path === 'services.rtty'));
	const mirror = diff.changed.find((e) => e.path === 'switch.port-mirror');
	assert.deepEqual(mirror.rows[0], ['Type', 'object', 'array of object']);
	assert.ok(diff.documented.some((e) => e.path === 'timeouts.offline'));
	assert.ok(!diff.changed.some((e) => e.path === 'timeouts.offline'));
});
