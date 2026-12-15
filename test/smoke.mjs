// Offline smoke test for dsh-one-click-update/client.js: a mini React and a fake
// fetch/market/desktop bridge drive the entry icon and the update page through
// its states (auto run, progress, retry, unsupported market, no desktop bridge).
//
// Run with `npm test` (Node 20+, no dependencies).
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
const checks = [];
const ok = (name, cond, extra) => {
	checks.push({ name, pass: !!cond, extra });
	if (!cond) console.log("FAIL", name, extra ?? "");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Mini React                                                          */
/* ------------------------------------------------------------------ */
function createReact() {
	let current = null;
	const roots = new Set();
	const effectsOf = (inst) => inst.hooks.filter((h) => h && h.kind === "effect");

	function useState(init) {
		const inst = current;
		const i = inst.index++;
		if (!inst.hooks[i]) inst.hooks[i] = { kind: "state", value: typeof init === "function" ? init() : init };
		const slot = inst.hooks[i];
		const set = (next) => {
			slot.value = typeof next === "function" ? next(slot.value) : next;
			renderInto(inst.root);
		};
		return [slot.value, set];
	}
	function useEffect(fn, deps) {
		const inst = current;
		const i = inst.index++;
		let slot = inst.hooks[i];
		if (!slot) slot = inst.hooks[i] = { kind: "effect", deps: undefined, cleanup: undefined, fn };
		slot.fn = fn;
		const prev = slot.deps;
		const changed = prev === undefined || deps === undefined || prev.length !== deps.length || deps.some((d, k) => !Object.is(d, prev[k]));
		if (changed) {
			slot.deps = deps;
			slot.pending = true;
		}
	}
	function useRef(value) {
		const inst = current;
		const i = inst.index++;
		if (!inst.hooks[i]) inst.hooks[i] = { kind: "ref", current: value };
		return inst.hooks[i];
	}
	function createElement(type, props, ...children) {
		const flat = [];
		const push = (c) => {
			if (c === null || c === undefined || c === false || c === true) return;
			if (Array.isArray(c)) return c.forEach(push);
			flat.push(c);
		};
		push(children);
		return { type, props: { ...(props || {}), children: flat.length === 0 ? undefined : flat.length === 1 ? flat[0] : flat } };
	}
	function expand(el) {
		if (el === null || el === undefined || typeof el === "boolean") return null;
		if (Array.isArray(el)) return el.map(expand);
		if (typeof el.type === "function") return expand(el.type(el.props));
		if (el.props && el.props.children !== undefined) return { type: el.type, props: { ...el.props, children: expand(el.props.children) } };
		return el;
	}
	function renderInto(root) {
		if (root.inst === null) root.inst = { hooks: [] };
		const inst = { index: 0, hooks: root.inst.hooks, root, props: root.props };
		root.inst = inst;
		current = inst;
		root.output = expand(root.Component(root.props));
		current = null;
		for (const slot of effectsOf(inst)) {
			if (!slot.pending) continue;
			slot.pending = false;
			if (typeof slot.cleanup === "function") slot.cleanup();
			slot.cleanup = slot.fn();
		}
	}
	function mount(Component, props) {
		const root = { Component, props, inst: null, output: null };
		roots.add(root);
		renderInto(root);
		return {
			root,
			get output() {
				return root.output;
			},
			rerender(next) {
				root.props = { ...root.props, ...(next || {}) };
				renderInto(root);
			},
			unmount() {
				for (const slot of effectsOf(root.inst)) if (typeof slot.cleanup === "function") slot.cleanup();
				roots.delete(root);
			}
		};
	}
	return { createElement, useState, useEffect, useRef, mount };
}

/* ------------------------------------------------------------------ */
/* Fake document / bridge                                              */
/* ------------------------------------------------------------------ */
function makeDocument() {
	const styles = new Map();
	const head = {
		children: [],
		appendChild(el) {
			this.children.push(el);
			el.isConnected = true;
			styles.set(el.id, el);
			return el;
		}
	};
	return {
		head,
		getElementById(id) {
			return styles.get(id) || null;
		},
		createElement() {
			return {
				id: "",
				textContent: "",
				isConnected: false,
				remove() {
					this.isConnected = false;
				}
			};
		}
	};
}

const bridgeCalls = { status: 0, subscribe: 0, open: 0, listeners: [] };
function makeBridge(phase, delayMs) {
	return {
		status: async () => {
			bridgeCalls.status++;
			if (delayMs) await sleep(delayMs);
			if (phase === undefined) return { phase: "idle" };
			if (phase === "available") return { phase, version: "9.9.9", percent: 0 };
			return { phase };
		},
		subscribe(listener) {
			bridgeCalls.subscribe++;
			bridgeCalls.listeners.push(listener);
			return () => {
				bridgeCalls.detached = true;
			};
		},
		open: async () => {
			bridgeCalls.open++;
		}
	};
}

/* ------------------------------------------------------------------ */
/* Fake market API                                                     */
/* ------------------------------------------------------------------ */
function makeApi(options) {
	const api = {
		posted: [],
		polls: {},
		summaryCalls: 0,
		summaryStatus: options.summaryStatus ?? 200,
		packages: options.packages ?? [],
		failNames: options.failNames ?? [],
		holdNames: options.holdNames ?? [],
		restartNames: options.restartNames ?? [],
		inUseNames: options.inUseNames ?? [],
		// The market's lock: how many POSTs answer 409 "busy" before it accepts one.
		busyNames: options.busyNames ?? {},
		// The market re-applied itself mid-run: the first poll finds no operation.
		lostNames: options.lostNames ?? [],
		// Same, but the install really did not land (the forced check still offers it).
		lostPendingNames: options.lostPendingNames ?? [],
		// The busy sentence arrives through the operation result, not the POST.
		busyOpNames: options.busyOpNames ?? [],
		busyLeft: new Map(),
		lostServed: new Set(),
		opBusyServed: new Set(),
		installedCalls: [],
		restarts: [],
		overlays: [],
		overlayStatus: options.overlayStatus ?? 200,
		// Whether this fake Host advertises the release-age override (index.js).
		overlayForce: options.overlayForce ?? false,
		// Pretend pnpm still holds the release even with the override.
		overlayHold: options.overlayHold ?? false,
		// A Host half older than the switch: the capability document has no `force`.
		overlayLegacy: options.overlayLegacy ?? false,
		// The target version is refused by the running DSH's compatibility gate.
		overlayIncompatible: options.overlayIncompatible ?? false,
		details: options.updatesDetail,
		detailsStatus: options.updatesDetailStatus ?? 200,
		detailCalls: 0,
		// Capability calls that fail (the Host is still reloading) before it answers.
		probeBusy: options.probeBusy ?? 0,
		// Earlier capability calls that must answer anyway (the page's own startup load).
		probeSkip: options.probeSkip ?? 0,
		probeFailures: 0,
		async fetch(url, init) {
			const method = (init && init.method) || "GET";
			const path = String(url);
			if (path.startsWith("/dsh-market/api/v1/capabilities")) {
				// A Host that has not finished reloading: the plugin's settle probe
				// fails and must wait for an answer instead of opening right away.
				if (api.probeSkip > 0) api.probeSkip -= 1;
				else if (api.probeBusy > 0) {
					api.probeBusy -= 1;
					api.probeFailures += 1;
					return Promise.reject(new Error("host is reloading"));
				}
				return resp(200, {
					schema: "dsh-market/update-api/v1",
					apiVersion: 1,
					runtime: "desktop",
					bootId: options.bootId ?? "boot-1",
					features: { check: true, update: true, progress: true, rollback: true, restart: false, updatesSummary: true },
					restart: { supported: false, managedBy: "desktop-host" }
				});
			}
			if (path.startsWith("/dsh-market/api/v1/updates/summary")) {
				api.summaryCalls += 1;
				if (api.summaryStatus === 404) return resp(404, { error: "not found" });
				return resp(200, { schema: "dsh-market/update-api/v1", checked: 7, updatable: api.packages.length, packages: api.packages });
			}
			// The market panel's own listing: the client reads it after the summary
			// for held releases and for the version an update really installs.
			if (path === "/dsh-market/updates" && method === "GET") {
				api.detailCalls += 1;
				if (api.detailsStatus !== 200) return resp(api.detailsStatus, { error: "not found" });
				return resp(200, { updates: api.details === void 0 ? {} : api.details });
			}
			// The single-package form of v1: the client asks it after an operation
			// record vanished, to learn what is on disk now.
			if (path.startsWith("/dsh-market/api/v1/updates?") && method === "GET") {
				const name = decodeURIComponent((path.match(/[?&]name=([^&]*)/) || [])[1] || "");
				api.installedCalls.push(name);
				const known = api.packages.find((pkg) => pkg.name === name);
				if (known === undefined) return resp(404, { error: "plugin is not installed" });
				if (api.lostPendingNames.indexOf(name) !== -1) {
					return resp(200, {
						schema: "dsh-market/update-api/v1",
						package: {
							name,
							source: known.source,
							installedVersion: known.installedVersion,
							latestVersion: known.latestVersion,
							updateAvailable: true
						}
					});
				}
				return resp(200, {
					schema: "dsh-market/update-api/v1",
					package: {
						name,
						source: known.source,
						installedVersion: known.latestVersion,
						latestVersion: known.latestVersion,
						updateAvailable: false
					}
				});
			}
			if (path === "/dsh-market/api/v1/updates" && method === "POST") {
				const name = JSON.parse(init.body).packageName;
				api.posted.push(name);
				const left = api.busyNames[name] === undefined ? 0 : api.busyNames[name];
				api.busyLeft.set(name, left);
				if (left > 0) {
					// What the lock answers while another operation is still running.
					api.busyNames[name] = left - 1;
					return resp(409, { failureCode: "OPERATION_BUSY", busy: true, error: "another plugin operation is running" });
				}
				return resp(202, { operation: { operationId: "op-" + name } });
			}
			if (path === "/dsh-one-click-update/restart" && method === "POST") {
				api.restarts.push(path);
				return resp(202, { ok: true, helper: "/tmp/helper.sh", restart: { supported: true, mode: "osascript" } });
			}
			if (path === "/dsh-one-click-update/overlay" && method === "GET") {
				// An older Host answers the capability document without `force` at
				// all; the page reads that absence as "update the Host half".
				if (api.overlayLegacy === true) return resp(200, { ok: true, overlay: true });
				return resp(200, {
					ok: true,
					overlay: true,
					force: api.overlayForce,
					releaseAgeOverride: api.overlayForce ? "--config.minimum-release-age=0" : undefined
				});
			}
			if (path === "/dsh-one-click-update/overlay" && method === "POST") {
				const payload = JSON.parse(init.body);
				api.overlays.push(payload);
				if (api.overlayStatus === 501) {
					return resp(501, {
						error: "overlaying a plugin needs the desktop app's package manager",
						hint: "restart DSH to load this route, or run pnpm add " + payload.name + "@" + payload.version
					});
				}
				if (api.overlayHold) {
					// pnpm's own refusal after the profile's minimumReleaseAge check.
					return resp(409, {
						ok: false,
						code: "RELEASE_TOO_FRESH",
						error: "the release is too fresh (release age held)"
					});
				}
				if (api.overlayIncompatible) {
					return resp(409, {
						ok: false,
						code: "incompatible-version",
						error:
							payload.name + "@" + payload.version +
							" is incompatible with DSH 0.3.0-rc.2: requirements {\"@deepseek-ai/dsh-client-ui\":\"^0.2.0-0\"}",
						hostVersion: "0.3.0-rc.2",
						incompatible: {
							name: payload.name,
							version: payload.version,
							runtimeVersion: "0.3.0-rc.2",
							requirements: { "@deepseek-ai/dsh-client-ui": "^0.2.0-0" }
						}
					});
				}
				return resp(200, {
					ok: true,
					name: payload.name,
					version: payload.version,
					from: "0.28.2",
					restartRequired: true,
					...(payload.force === true ? { forced: true, releaseAgeOverride: "--config.minimum-release-age=0" } : {})
				});
			}
			if (path.startsWith("/dsh-market/api/v1/operations?operationId=")) {
				const id = decodeURIComponent(path.split("=")[1]);
				const n = (api.polls[id] = (api.polls[id] || 0) + 1);
				const name = id.slice(3);
				// A re-applied market keeps the install but loses the record; only the
				// first poll of a lost operation sees the 404.
				if (api.lostNames.indexOf(name) !== -1 && api.lostServed.has(name) === false) {
					api.lostServed.add(name);
					return resp(404, { schema: "dsh-market/update-api/v1", error: "operation not found in this host process" });
				}
				if (n < 2) return resp(200, { operation: { operationId: id, state: "running", percent: 55 } });
				// The busy sentence delivered through the operation result, once.
				if (api.busyOpNames.indexOf(name) !== -1 && api.opBusyServed.has(name) === false) {
					api.opBusyServed.add(name);
					return resp(200, { operation: { operationId: id, state: "failed", failure: { message: "another plugin operation is running" } } });
				}
				if (api.holdNames.indexOf(name) !== -1) {
					// What the market really answers for a maturity hold: a failed
					// operation whose 409 body carried no `stale` flag, so the v1 API
					// reports the generic busy code and the Chinese hold sentence.
					return resp(200, {
						operation: {
							operationId: id,
							state: "failed",
							failure: { code: "OPERATION_BUSY", message: "当前最新版仍在等待期；请刷新市场以确认可安装的成熟版本。", retryable: true }
						}
					});
				}
				if (api.inUseNames.indexOf(name) !== -1) {
					// What the market answers when the desktop app refuses to remove a
					// mounted bundle: the failure code is exactly `bundle-in-use`.
					return resp(200, {
						operation: {
							operationId: id,
							state: "failed",
							failure: {
								code: "bundle-in-use",
								message:
									"这个插件正在使用中，桌面端不允许现在移除 / the plugin is in use, and the desktop app will not remove it right now (bundle-in-use)",
								retryable: false
							}
						}
					});
				}
				if (api.failNames.indexOf(name) !== -1) {
					return resp(200, {
						operation: { operationId: id, state: "failed", failure: { code: "AGENTS_RUNNING", message: "agents are running", retryable: true } }
					});
				}
				return resp(200, {
					operation: {
						operationId: id,
						state: "succeeded",
						installedVersion: "9.9.9",
						restartRequired: api.restartNames.indexOf(name) !== -1
					}
				});
			}
			throw new Error("unexpected fetch " + method + " " + path);
		}
	};
	return api;
}

function resp(status, body) {
	return {
		status,
		ok: status >= 200 && status < 300,
		json: async () => body,
		text: async () => JSON.stringify(body)
	};
}

/* ------------------------------------------------------------------ */
/* Load one module instance                                            */
/* ------------------------------------------------------------------ */
async function load(options) {
	const document = makeDocument();
	const localStorage = { data: new Map(), setItem(k, v) { this.data.set(k, v); }, getItem(k) { return this.data.get(k) ?? null; }, removeItem(k) { this.data.delete(k); } };
	for (const [key, value] of Object.entries(options.storage ?? {})) localStorage.data.set(key, value);
	const api = makeApi(options);
	const reloads = { count: 0 };
	const sessionStorage = { data: new Map(), setItem(k, v) { this.data.set(k, v); }, getItem(k) { return this.data.get(k) ?? null; } };
	const sandbox = {
		document,
		location: { reload() { reloads.count += 1; } },
		sessionStorage,
		localStorage,
		fetch: (url, init) => api.fetch(url, init),
		console,
		setTimeout,
		clearTimeout,
		AbortController,
		AbortSignal,
		Promise,
		Math,
		JSON,
		Object,
		Array,
		String,
		Number,
		Set,
		Error,
		Infinity
	};
	let factory = null;
	sandbox.globalThis = sandbox;
	sandbox.window = sandbox;
	sandbox.__ModuleLoader__ = {
		load(def) {
			factory = def.factory;
			sandbox.__loadedId = def.id;
		}
	};
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox, { filename: "client.js" });
	const React = createReact();
	const requires = [];
	const mod = factory((name) => {
		requires.push(name);
		if (name === "react") return React;
		throw new Error("unexpected require " + name);
	});
	const dicts = {};
	const registered = [];
	const injectedKeys = [];
	const ctx = {
		effect(fn) {
			fn();
			return () => {};
		},
		on() {
			return () => {};
		},
		locale: {
			register(ns, dict) {
				dicts[ns] = dict;
				return () => {};
			},
			bind(ns) {
				return (key, params) => {
					const bag = dicts[ns] || {};
					const raw = (bag.zh && bag.zh[key]) ?? key;
					return params ? raw.replace(/\{(\w+)\}/g, (m, k) => (params[k] === undefined ? m : String(params[k]))) : raw;
				};
			}
		},
		slots: {
			inject(key, cb) {
				injectedKeys.push(key);
				return cb();
			},
			register(o, c) {
				registered.push({ options: o, component: c });
				return () => {};
			}
		}
	};
	if (options.bridge !== false) sandbox.window.dshDesktop = { updates: makeBridge(options.appPhase, options.statusDelay) };
	mod.apply(ctx);
	const t = ctx.locale.bind("dsh-one-click-update");
	return { sandbox, api, mod, React, requires, dicts, registered, injectedKeys, document, t, reloads, sessionStorage, localStorage };
}

function textOf(node) {
	if (node === null || node === undefined) return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (typeof node !== "object") return "";
	if (node.props && node.props.children !== undefined) return textOf(node.props.children);
	return "";
}
function findButton(node, label) {
	if (node === null || typeof node !== "object") return undefined;
	if (Array.isArray(node)) {
		for (const child of node) {
			const hit = findButton(child, label);
			if (hit !== undefined) return hit;
		}
		return undefined;
	}
	if (node.type === "button" && textOf(node).includes(label)) return node;
	if (node.props && node.props.children !== undefined) return findButton(node.props.children, label);
	return undefined;
}

/* ------------------------------------------------------------------ */
/* Scenario 1 — plugins updatable + app update available               */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "available",
		packages: [
			{ name: "alpha", source: "npm", installedVersion: "1.0.0", latestVersion: "1.1.0" },
			{ name: "beta", source: "npm", installedVersion: "2.0.0", latestVersion: "2.1.0" }
		],
		holdNames: ["beta"],
		restartNames: ["alpha"]
	});
	ok("module id", env.sandbox.__loadedId === "dsh-one-click-update", env.sandbox.__loadedId);
	ok("requires only react", JSON.stringify(env.requires) === '["react"]', JSON.stringify(env.requires));
	ok("inject list", JSON.stringify(env.mod.inject) === '["slots","locale"]', JSON.stringify(env.mod.inject));
	await sleep(80);
	ok("market summary fetched", env.api.summaryCalls === 1, env.api.summaryCalls);
	ok("styles injected", [...env.document.head.children].some((el) => el.id === "dsh-one-click-update-style" && String(el.textContent).includes(".dsh-ocu-rows")));
	ok("locale dicts", !!(env.dicts["dsh-one-click-update"] && env.dicts["dsh-one-click-update"].zh && env.dicts["dsh-one-click-update"].en));
	ok("slot inject keys", JSON.stringify(env.injectedKeys) === '["sidebar.panellist","main"]', JSON.stringify(env.injectedKeys));

	const entry = env.registered.find((r) => r.options.name === "sidebar.panellist");
	const page = env.registered.find((r) => r.options.name === "main");
	ok("panellist register", !!entry && entry.options.id === "one-click-update" && entry.options.order === 5, entry && entry.options);
	ok("panellist label", entry && entry.options.label() === "一键更新", entry && entry.options.label());
	ok("main register", !!page && page.options.key === "one-click-update", page && page.options);

	const glyph = env.React.mount(entry.component, { t: env.t, size: 16 });
	ok("glyph tone available with plugin updates", glyph.output.props["data-tone"] === "available", glyph.output.props["data-tone"]);
	ok("glyph title counts plugins", String(glyph.output.props.title).includes("2 个插件可更新"), glyph.output.props.title);
	glyph.unmount();

	const view = env.React.mount(page.component, { t: env.t });
	const initial = JSON.stringify(view.output);
	ok("page title", initial.includes("一键更新"), initial.slice(0, 200));
	ok("page sections", initial.includes("插件市场") && initial.includes("DSH 桌面 App"), initial.slice(0, 400));
	ok("page shows a plugin action", /全部更新|更新中/.test(initial), initial.slice(0, 600));

	await sleep(350);
	ok("auto run posts first plugin", env.api.posted[0] === "alpha", JSON.stringify(env.api.posted));
	const running = JSON.stringify(view.output);
	ok("running status text", running.includes("正在更新"), running.slice(0, 800));
	ok("running progress bar", running.includes("dsh-ocu-bar"), running.slice(0, 800));

	await sleep(2600);
	ok("both plugins posted once", JSON.stringify(env.api.posted) === '["alpha","beta"]', JSON.stringify(env.api.posted));
	const done = JSON.stringify(view.output);
	ok("row shows versions", done.includes("1.1.0") && done.includes("\u2192"), done.slice(0, 1200));
	ok("row shows installed", done.includes("已更新到 9.9.9"), done.slice(0, 1200));
	ok("row shows the maturity hold", done.includes("等待成熟期"), done.slice(0, 1600));
	ok("held plugin is not retryable", !done.includes("重试失败项") && done.includes("重新检查"), done.slice(0, 1600));
	ok("restart hint shown", done.includes("需要重启"), done.slice(0, 1600));
	ok("restart button shown", done.includes("立即重启 DSH"), done.slice(0, 1600));
	ok("restart required keeps the page alive", env.reloads.count === 0, env.reloads.count);
	ok("app flow auto-started once", bridgeCalls.open === 1, bridgeCalls.open);
	ok("app section present", done.includes("发现新版本"), done.slice(0, 2000));

	const restartButton = findButton(view.output, "立即重启 DSH");
	ok("restart button is clickable", !!restartButton, restartButton);
	if (restartButton) {
		await restartButton.props.onClick();
		await sleep(60);
		const restarting = JSON.stringify(view.output);
		ok("restart posts to the plugin route", env.api.restarts.length === 1, JSON.stringify(env.api.restarts));
		ok("restart status shown", restarting.includes("正在重启 DSH"), restarting.slice(0, 1400));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 2 — nothing to update                                      */
/* ------------------------------------------------------------------ */
{
	const env = await load({ appPhase: "idle", packages: [] });
	await sleep(80);
	const entry = env.registered.find((r) => r.options.name === "sidebar.panellist");
	const page = env.registered.find((r) => r.options.name === "main");
	const glyph = env.React.mount(entry.component, { t: env.t, size: 16 });
	ok("glyph idle when nothing to do", glyph.output.props["data-tone"] === "idle", glyph.output.props["data-tone"]);
	ok("glyph idle title", String(glyph.output.props.title).includes("所有插件都是最新版本"), glyph.output.props.title);
	glyph.unmount();
	const view = env.React.mount(page.component, { t: env.t });
	const text = JSON.stringify(view.output);
	ok("page says plugins up to date", text.includes("所有插件都是最新版本"), text.slice(0, 600));
	ok("no update posted", env.api.posted.length === 0, JSON.stringify(env.api.posted));
	await sleep(300);
	ok("app not auto-run when idle", bridgeCalls.open === 1, bridgeCalls.open); // still 1 from scenario 1
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 3 — market missing (404)                                   */
/* ------------------------------------------------------------------ */
{
	const env = await load({ appPhase: "idle", summaryStatus: 404 });
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	const text = JSON.stringify(view.output);
	ok("unsupported market notice", text.includes("未检测到插件市场"), text.slice(0, 600));
	ok("unsupported disables button", view.output && JSON.stringify(view.output).includes('"disabled":true'), text.slice(0, 800));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 4 — plain browser tab (no desktop bridge)                  */
/* ------------------------------------------------------------------ */
{
	const env = await load({ bridge: false, appPhase: "idle", packages: [] });
	await sleep(80);
	const entry = env.registered.find((r) => r.options.name === "sidebar.panellist");
	const page = env.registered.find((r) => r.options.name === "main");
	const glyph = env.React.mount(entry.component, { t: env.t, size: 16 });
	ok("no bridge keeps glyph usable", ["idle", "available"].indexOf(glyph.output.props["data-tone"]) !== -1, glyph.output.props["data-tone"]);
	glyph.unmount();
	const view = env.React.mount(page.component, { t: env.t });
	const text = JSON.stringify(view.output);
	ok("no bridge explains app limit", text.includes("仅在桌面 App 内可用"), text.slice(0, 800));
	ok("no bridge disables app button", text.includes('"disabled":true'), text.slice(0, 800));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 5 — late app status reply after the plugin run             */
/* ------------------------------------------------------------------ */
{
	const before = bridgeCalls.open;
	const env = await load({ appPhase: "available", packages: [], statusDelay: 400 });
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(150);
	ok("late app status: no open before the reply", bridgeCalls.open === before, bridgeCalls.open);
	await sleep(600);
	ok("late app status still auto-opens once", bridgeCalls.open === before + 1, bridgeCalls.open);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 6 — a transient failure is still retryable                 */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "beta", source: "npm", installedVersion: "2.0.0", latestVersion: "2.1.0" }],
		failNames: ["beta"]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const text = JSON.stringify(view.output);
	ok("transient failure keeps the retry action", text.includes("重试失败项"), text.slice(0, 1400));
	ok("transient failure shows its message", text.includes("agents are running"), text.slice(0, 1400));
	ok("failed row is moved into its own failed card", text.includes("dsh-ocu-card-failed") && text.includes("dsh-ocu-rows-failed") && text.includes("dsh-ocu-row-retry"), text.slice(0, 1600));
	ok("failed card sits ahead of the other sections", text.indexOf("dsh-ocu-card-failed") < text.indexOf('"className":"dsh-ocu-card-title","children":"插件市场"'), text.slice(0, 1600));
	ok("failed card counts and labels the failed plugin", text.includes("更新失败") && text.includes("1 个插件未能更新") && text.includes("beta") && text.includes("2.1.0"), text.slice(0, 1600));
	ok("failed card explains the separate section", text.includes("已单独列在这里") && text.includes("重试"), text.slice(0, 1600));
	ok("a failed run does not reload the page", env.reloads.count === 0, env.reloads.count);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 7 — only a held release: nothing to retry                  */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "gamma", source: "npm", installedVersion: "3.0.0", latestVersion: "3.1.0" }],
		holdNames: ["gamma"]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const text = JSON.stringify(view.output);
	ok("held-only run counts the hold", text.includes("1 个等待成熟期"), text.slice(0, 1400));
	ok("held-only run offers no retry", !text.includes("重试失败项") && text.includes("重新检查"), text.slice(0, 1400));
	ok("held-only run does not reload", env.reloads.count === 0, env.reloads.count);
	ok("held row explains itself", text.includes("等待成熟期（发布满期限后可更新）"), text.slice(0, 1800));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 8 — client-only update: the page reloads itself            */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "delta", source: "npm", installedVersion: "4.0.0", latestVersion: "4.1.0" }]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(4200);
	const text = JSON.stringify(view.output);
	ok("client-only update reloads the page once", env.reloads.count === 1, env.reloads.count);
	ok("client-only update explains the reload", text.includes("刷新页面后即可新建会话"), text.slice(0, 1400));
	ok("reload is stamped to stop loops", env.sessionStorage.getItem("dsh-one-click-update:refreshed-at") !== null, [...env.sessionStorage.data.keys()]);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 9 — a restart reminder survives a page reload              */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		storage: { "dsh-one-click-update:restart-pending": JSON.stringify({ bootId: "boot-1", at: Date.now() }) }
	});
	await sleep(80);
	const entry = env.registered.find((r) => r.options.name === "sidebar.panellist");
	const page = env.registered.find((r) => r.options.name === "main");
	const glyph = env.React.mount(entry.component, { t: env.t, size: 16 });
	ok("restart reminder marks the glyph", glyph.output.props["data-tone"] === "available", glyph.output.props["data-tone"]);
	ok("restart reminder changes the tooltip", String(glyph.output.props.title).includes("需要重启 DSH"), glyph.output.props.title);
	glyph.unmount();
	const view = env.React.mount(page.component, { t: env.t });
	const text = JSON.stringify(view.output);
	ok("restart reminder survives a reload", text.includes("需要重启 DSH 后生效"), text.slice(0, 1400));
	ok("restart reminder keeps the button", text.includes("立即重启 DSH"), text.slice(0, 1400));
	ok("restart reminder does not reload the page", env.reloads.count === 0, env.reloads.count);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 10 — the Host did reboot, the stale reminder is dropped    */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		storage: { "dsh-one-click-update:restart-pending": JSON.stringify({ bootId: "boot-old", at: Date.now() }) }
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	const text = JSON.stringify(view.output);
	ok("stale restart reminder is ignored", !text.includes("需要重启 DSH 后生效"), text.slice(0, 1400));
	ok("stale restart reminder is erased", env.localStorage.getItem("dsh-one-click-update:restart-pending") === null, [...env.localStorage.data.keys()]);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 11 — a mounted plugin is installed over instead of refused */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "dsh-better-sidebar", source: "npm", installedVersion: "0.28.2", latestVersion: "0.30.1" }],
		inUseNames: ["dsh-better-sidebar"]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const text = JSON.stringify(view.output);
	ok("in-use plugin tries the market first", JSON.stringify(env.api.posted) === '["dsh-better-sidebar"]', JSON.stringify(env.api.posted));
	ok(
		"in-use plugin falls back to the overlay route",
		env.api.overlays.length === 1 && env.api.overlays[0].name === "dsh-better-sidebar" && env.api.overlays[0].version === "0.30.1",
		JSON.stringify(env.api.overlays)
	);
	ok("overlay install counts as updated", text.includes("已覆盖安装 0.30.1，重启后生效"), text.slice(0, 1600));
	ok("overlay install explains the restart", text.includes("需要重启") && text.includes("立即重启 DSH"), text.slice(0, 1600));
	ok("overlay install is summarized", text.includes("插件更新完成") && text.includes("1 个已更新"), text.slice(0, 1600));
	ok("overlay install is not retryable", !text.includes("重试失败项"), text.slice(0, 1600));
	ok("overlay install keeps the page alive", env.reloads.count === 0, env.reloads.count);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 12 — no overlay route: the in-use plugin stays blocked     */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "dsh-better-sidebar", source: "npm", installedVersion: "0.28.2", latestVersion: "0.30.1" }],
		inUseNames: ["dsh-better-sidebar"],
		overlayStatus: 501
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const text = JSON.stringify(view.output);
	ok("missing overlay route is reported", env.api.overlays.length === 1, JSON.stringify(env.api.overlays));
	ok("blocked plugin says it is in use", text.includes("正在使用中，需重启后更新"), text.slice(0, 1600));
	ok("blocked plugin carries the hint", text.includes("pnpm add dsh-better-sidebar@0.30.1"), text.slice(0, 1600));
	ok("blocked plugin explains the restart", text.includes("当前 Host 还不支持覆盖安装") && text.includes("重启 DSH"), text.slice(0, 1600));
	ok("blocked plugin offers the restart", text.includes("立即重启 DSH"), text.slice(0, 1600));
	ok("blocked plugin is summarized", text.includes("1 个需重启后更新"), text.slice(0, 1600));
	ok("blocked plugin is not retried as a failure", !text.includes("重试失败项"), text.slice(0, 1600));
	ok("blocked plugin does not reload the page", env.reloads.count === 0, env.reloads.count);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 13 — a held newer release beside a mature update           */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [
			{ name: "alpha", source: "npm", installedVersion: "1.0.0", latestVersion: "1.1.0" },
			{ name: "beta", source: "npm", installedVersion: "2.0.0", latestVersion: "2.1.0" }
		],
		updatesDetail: {
			alpha: {
				updateAvailable: true,
				current: "1.0.0",
				latest: "1.1.0",
				eligibleVersion: "1.0.5",
				heldUpdate: { latest: "1.1.0", until: "2026-11-16T20:45:23.139Z" }
			},
			beta: { updateAvailable: true, current: "2.0.0", latest: "2.1.0", eligibleVersion: "2.1.0" },
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20", until: "2026-11-16T22:45:23.139Z" }
			}
		}
	});
	await sleep(80);
	const entry = env.registered.find((r) => r.options.name === "sidebar.panellist");
	const page = env.registered.find((r) => r.options.name === "main");
	const glyph = env.React.mount(entry.component, { t: env.t, size: 16 });
	ok("market details read once", env.api.detailCalls === 1, env.api.detailCalls);
	ok("held plugin leaves the update count", String(glyph.output.props.title).includes("1 个插件可更新，2 个等待成熟期"), glyph.output.props.title);
	glyph.unmount();
	const view = env.React.mount(page.component, { t: env.t });
	const early = JSON.stringify(view.output);
	ok("held plugins get the held card", early.includes("dsh-ocu-card-held") && early.includes("dshmarket") && early.includes("alpha"), early.slice(0, 1600));
	ok("held plugin is never offered as an update", !early.includes("1.0.5") && early.includes("2.1.0"), early.slice(0, 1600));
	await sleep(2600);
	const done = JSON.stringify(view.output);
	ok("only the unheld plugin is posted", JSON.stringify(env.api.posted) === '["beta"]', JSON.stringify(env.api.posted));
	ok("held card survives the run", done.includes("dsh-ocu-card-held") && done.includes("dshmarket") && done.includes("1.1.0"), done.slice(0, 1800));
	ok("held card says when the release clears", done.includes("后可更新") && done.includes("1.73.20"), done.slice(0, 1800));
	view.unmount();
}

/* Scenario 14 — only held releases: nothing to post                   */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		updatesDetail: {
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20" }
			}
		}
	});
	await sleep(80);
	const entry = env.registered.find((r) => r.options.name === "sidebar.panellist");
	const page = env.registered.find((r) => r.options.name === "main");
	const glyph = env.React.mount(entry.component, { t: env.t, size: 16 });
	ok("held-only keeps the glyph idle", glyph.output.props["data-tone"] === "idle", glyph.output.props["data-tone"]);
	ok("held-only tooltip is not 'up to date'", String(glyph.output.props.title).includes("暂无可以更新的插件，1 个等待成熟期"), glyph.output.props.title);
	glyph.unmount();
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(300);
	const text = JSON.stringify(view.output);
	ok("held-only page names the category", text.includes("dsh-ocu-card-held") && text.includes("dshmarket"), text.slice(0, 1600));
	ok("held-only page explains the wait", text.includes("发布满期限后可更新"), text.slice(0, 1600));
	ok("held-only page offers no run", text.includes("重新检查") && !text.includes("全部更新"), text.slice(0, 1600));
	ok("held-only posts nothing", env.api.posted.length === 0, JSON.stringify(env.api.posted));
	ok("held-only does not reload", env.reloads.count === 0, env.reloads.count);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 15 — no details route: plain v1 behaviour                  */
/* ------------------------------------------------------------------ */
{
	const env = await load({ appPhase: "idle", packages: [], updatesDetailStatus: 404 });
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(300);
	const text = JSON.stringify(view.output);
	ok("missing details route says up to date", text.includes("所有插件都是最新版本"), text.slice(0, 1200));
	ok("missing details route draws no held card", !text.includes("dsh-ocu-card-held"), text.slice(0, 1600));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 16 — the operation record vanished, the install landed      */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "alpha", source: "npm", installedVersion: "1.0.0", latestVersion: "1.1.0" }],
		lostNames: ["alpha"]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(1600);
	const text = JSON.stringify(view.output);
	ok("lost record is checked against disk", JSON.stringify(env.api.installedCalls) === '["alpha"]', JSON.stringify(env.api.installedCalls));
	ok("lost record that landed is a success", text.includes("已更新到 1.1.0"), text.slice(0, 1400));
	ok("landed install is not posted twice", JSON.stringify(env.api.posted) === '["alpha"]', JSON.stringify(env.api.posted));
	ok("landed install asks for a restart", text.includes("需要重启"), text.slice(0, 1600));
	ok("landed install shows no raw 404 sentence", !text.includes("operation not found"), text.slice(0, 1600));
	ok("landed install is not a failure", !text.includes("失败："), text.slice(0, 1600));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 17 — the record vanished and the install did not land       */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "alpha", source: "npm", installedVersion: "1.0.0", latestVersion: "1.1.0" }],
		lostNames: ["alpha"],
		lostPendingNames: ["alpha"]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const text = JSON.stringify(view.output);
	ok("unlanded record is checked on disk", JSON.stringify(env.api.installedCalls) === '["alpha"]', JSON.stringify(env.api.installedCalls));
	ok("unlanded record is started again", JSON.stringify(env.api.posted) === '["alpha","alpha"]', JSON.stringify(env.api.posted));
	ok("restarted update finishes", text.includes("已更新到 9.9.9"), text.slice(0, 1400));
	ok("restarted update shows no raw 404 sentence", !text.includes("operation not found"), text.slice(0, 1600));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 18 — the busy lock is waited out, not reported              */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "alpha", source: "npm", installedVersion: "1.0.0", latestVersion: "1.1.0" }],
		busyNames: { alpha: 2 }
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(900);
	const waiting = JSON.stringify(view.output);
	ok("busy lock shows a wait, not a stall", waiting.includes("等待其他更新结束"), waiting.slice(0, 1200));
	ok("busy lock is not shown as a failure", !waiting.includes("another plugin operation is running"), waiting.slice(0, 1400));
	await sleep(5000);
	const text = JSON.stringify(view.output);
	ok("busy lock is retried", JSON.stringify(env.api.posted) === '["alpha","alpha","alpha"]', JSON.stringify(env.api.posted));
	ok("busy lock ends as updated", text.includes("已更新到 9.9.9"), text.slice(0, 1400));
	ok("busy lock leaves no failure text", !text.includes("失败："), text.slice(0, 1600));
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 19 — the busy sentence arrives via the operation result     */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "alpha", source: "npm", installedVersion: "1.0.0", latestVersion: "1.1.0" }],
		busyOpNames: ["alpha"]
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(3200);
	const text = JSON.stringify(view.output);
	ok("operation-level busy is retried", JSON.stringify(env.api.posted) === '["alpha","alpha"]', JSON.stringify(env.api.posted));
	ok("operation-level busy ends as updated", text.includes("已更新到 9.9.9"), text.slice(0, 1400));
	ok("operation-level busy leaves no raw sentence", !text.includes("another plugin operation is running"), text.slice(0, 1600));
	const zh = env.dicts["dsh-one-click-update"].zh;
	const en = env.dicts["dsh-one-click-update"].en;
	ok("busy and lost have their own sentences", typeof zh["plugins.busy"] === "string" && typeof zh["plugins.lost"] === "string" && typeof en["plugins.lost"] === "string");
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 20 — the skip-hold switch installs a held release now       */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		overlayForce: true,
		storage: { "dsh-one-click-update:skip-hold": "1" },
		updatesDetail: {
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20", until: "2026-11-16T22:45:23.139Z" }
			}
		}
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(200);
	const early = JSON.stringify(view.output);
	ok("the skip switch is drawn", early.includes("跳过冷静期"), early.slice(0, 2200));
	ok("the switch explains itself", early.includes("可以立即安装"), early.slice(0, 2200));
	const button = findButton(view.output, "立即更新");
	ok("a held row offers install now", !!button, button);
	if (button) {
		await button.props.onClick();
		await sleep(120);
		ok(
			"the overlay is asked to skip the hold",
			JSON.stringify(env.api.overlays) === '[{"name":"dshmarket","version":"1.73.20","force":true}]',
			JSON.stringify(env.api.overlays)
		);
		const after = JSON.stringify(view.output);
		ok("the installed row leaves the held card", !after.includes("dsh-ocu-card-held"), after.slice(0, 1800));
		ok("the skip ends with a restart", after.includes("立即重启 DSH"), after.slice(0, 1800));
		ok("the restart reminder is stored", env.localStorage.getItem("dsh-one-click-update:restart-pending") !== null, env.localStorage.getItem("dsh-one-click-update:restart-pending"));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 21 — switch on, but the Host has no pnpm to install with    */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		overlayForce: false,
		holdNames: ["dshmarket"],
		storage: { "dsh-one-click-update:skip-hold": "1" },
		updatesDetail: {
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20" }
			}
		}
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(200);
	const button = findButton(view.output, "立即更新");
	ok("the switch works on an older Host", !!button, button);
	if (button) {
		await button.props.onClick();
		await sleep(1900);
		ok("the market is asked with force", JSON.stringify(env.api.posted) === '["dshmarket"]', JSON.stringify(env.api.posted));
		ok("no overlay without host support", env.api.overlays.length === 0, JSON.stringify(env.api.overlays));
		const after = JSON.stringify(view.output);
		ok("a Host without pnpm is named as such", after.includes("没有可用的 pnpm 上下文"), after.slice(0, 2200));
		ok("the manual install command is complete", after.includes("pnpm add dshmarket@1.73.20 --save-exact --config.minimum-release-age=0"), after.slice(0, 2400));
		ok("the stale Host half is not blamed", !after.includes("Host 半部"), after.slice(0, 2200));
		ok("the row stays for a retry", after.includes("dsh-ocu-card-held") && after.includes("1.73.20"), after.slice(0, 2200));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 21b — switch on, but the loaded Host half predates it       */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		overlayLegacy: true,
		holdNames: ["dshmarket"],
		storage: { "dsh-one-click-update:skip-hold": "1" },
		updatesDetail: {
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20" }
			}
		}
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(200);
	const button = findButton(view.output, "立即更新");
	ok("the switch also works against an older Host", !!button, button);
	if (button) {
		await button.props.onClick();
		await sleep(1900);
		const after = JSON.stringify(view.output);
		ok("an older Host half is named", after.includes("Host 半部"), after.slice(0, 2200));
		ok("no manual command is offered for a stale Host", !after.includes("pnpm add dshmarket"), after.slice(0, 2400));
		ok("the older Host row stays for a retry", after.includes("dsh-ocu-card-held"), after.slice(0, 2200));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 22 — a run that parked a package as "waiting" gets settled  */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "gamma", source: "npm", installedVersion: "3.0.0", latestVersion: "3.1.0" }],
		holdNames: ["gamma"],
		overlayForce: true,
		storage: { "dsh-one-click-update:skip-hold": "1" }
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const parked = JSON.stringify(view.output);
	ok("a held run parks the row in the held card", parked.includes("1 个等待成熟期") && parked.includes("dsh-ocu-card-held"), parked.slice(0, 1600));
	const button = findButton(view.output, "立即更新");
	ok("the parked row can be installed now", !!button, button);
	if (button) {
		await button.props.onClick();
		await sleep(150);
		ok(
			"the parked row is installed with the override",
			JSON.stringify(env.api.overlays) === '[{"name":"gamma","version":"3.1.0","force":true}]',
			JSON.stringify(env.api.overlays)
		);
		const after = JSON.stringify(view.output);
		ok("the settled row leaves the held card", !after.includes("dsh-ocu-card-held"), after.slice(0, 1800));
		ok("the settled row reads as installed", after.includes("3.1.0"), after.slice(0, 1800));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 23 — the override is passed and pnpm still refuses         */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		overlayForce: true,
		overlayHold: true,
		holdNames: ["dshmarket"],
		storage: { "dsh-one-click-update:skip-hold": "1" },
		updatesDetail: {
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20" }
			}
		}
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(200);
	const button = findButton(view.output, "立即更新");
	ok("the override path is offered", !!button, button);
	if (button) {
		await button.props.onClick();
		await sleep(300);
		const after = JSON.stringify(view.output);
		ok(
			"the override reaches pnpm once",
			JSON.stringify(env.api.overlays) === '[{"name":"dshmarket","version":"1.73.20","force":true}]',
			JSON.stringify(env.api.overlays)
		);
		ok("a refusal after the override is not a wait", after.includes("pnpm 仍拒绝安装"), after.slice(0, 2400));
		ok("the refused row stays for a retry", after.includes("dsh-ocu-card-held"), after.slice(0, 2200));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 24 — the restart stays reachable with nothing pending      */
/* ------------------------------------------------------------------ */
{
	const env = await load({ packages: [] });
	await sleep(120);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	const text = JSON.stringify(view.output);
	ok("restart is offered with nothing pending", text.includes("立即重启 DSH"), text.slice(0, 1400));
	const button = findButton(view.output, "立即重启 DSH");
	ok("idle restart is the quiet variant", button !== undefined && String(button.props.className).includes("dsh-ocu-primary-quiet"), button && button.props.className);
	ok("idle restart does not warn", button !== undefined && !String(button.props.className).includes("warn"), button && button.props.className);
	ok("idle restart explains itself", button !== undefined && String(button.props.title).includes("随时可以重启"), button && button.props.title);
	if (button !== undefined) {
		await button.props.onClick();
		await sleep(60);
		const after = JSON.stringify(view.output);
		ok("idle restart reaches the host route", env.api.restarts.length === 1, JSON.stringify(env.api.restarts));
		ok("idle restart shows progress", after.includes("正在重启 DSH"), after.slice(0, 1400));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario — a failed install handoff retries once, by itself         */
/* ------------------------------------------------------------------ */
{
	const env = await load({ appPhase: "available", packages: [] });
	await sleep(140);
	const page = env.registered.find((r) => r.options.name === "main");
	const before = bridgeCalls.open;
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(160);
	ok("install retry: the app flow opened once", bridgeCalls.open === before + 1, bridgeCalls.open);
	const listeners = bridgeCalls.listeners;
	listeners[listeners.length - 1].call(void 0, { phase: "error", failure: "install", version: "9.9.9" });
	await sleep(80);
	const retrying = JSON.stringify(view.output);
	ok("install retry: the retry is announced", retrying.includes("正在自动重试"), retrying.slice(0, 1200));
	ok("install retry: the retry button is busy", retrying.includes('"data-busy":"true"'), retrying.slice(0, 1600));
	await sleep(5400);
	ok("install retry: the install is opened again", bridgeCalls.open === before + 2, bridgeCalls.open);
	await sleep(300);
	ok("install retry: only one automatic retry", bridgeCalls.open === before + 2, bridgeCalls.open);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario — a Host still busy after the plugin run delays the open   */
/* ------------------------------------------------------------------ */
{
	const env = await load({ appPhase: "available", packages: [], probeSkip: 1, probeBusy: 1 });
	const before = bridgeCalls.open;
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(900);
	ok("busy host: the open waits for the probe", bridgeCalls.open === before, bridgeCalls.open);
	ok("busy host: the first probe failed", env.api.probeFailures === 1, env.api.probeFailures);
	await sleep(2600);
	ok("busy host: the open follows a settled Host", bridgeCalls.open === before + 1, bridgeCalls.open);
	ok("busy host: the probe answered in the end", env.api.probeFailures === 1, env.api.probeFailures);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 25 — an incompatible target refused by the Host overlay    */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [{ name: "dsh-better-sidebar", source: "npm", installedVersion: "0.28.2", latestVersion: "0.31.0" }],
		inUseNames: ["dsh-better-sidebar"],
		overlayIncompatible: true
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(2600);
	const text = JSON.stringify(view.output);
	ok(
		"an incompatible overlay is attempted through the fallback",
		env.api.overlays.length === 1 && env.api.overlays[0].version === "0.31.0",
		JSON.stringify(env.api.overlays)
	);
	ok("an incompatible target gets a localized reason", text.includes("失败：与当前 DSH 版本不兼容"), text.slice(0, 1800));
	ok("an incompatible target is not retryable", !text.includes("重试失败项"), text.slice(0, 1800));
	ok("an incompatible failure is still listed in the failed card", text.includes("dsh-ocu-card-failed") && text.includes("dsh-ocu-rows-failed") && !text.includes("dsh-ocu-row-retry"), text.slice(0, 1800));
	ok("the refusal keeps its detail as a tooltip", text.includes("@deepseek-ai/dsh-client-ui"), text.slice(0, 1800));
	const zh = env.dicts["dsh-one-click-update"].zh;
	const en = env.dicts["dsh-one-click-update"].en;
	ok(
		"incompatible has zh/en sentences",
		typeof zh["plugins.incompatible"] === "string" && typeof en["plugins.incompatible"] === "string"
	);
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Scenario 26 — forcing a held release also respects the Host gate    */
/* ------------------------------------------------------------------ */
{
	const env = await load({
		appPhase: "idle",
		packages: [],
		overlayForce: true,
		overlayIncompatible: true,
		storage: { "dsh-one-click-update:skip-hold": "1" },
		updatesDetail: {
			dshmarket: {
				updateAvailable: false,
				current: "1.73.19",
				latest: "1.73.20",
				heldUpdate: { latest: "1.73.20" }
			}
		}
	});
	await sleep(80);
	const page = env.registered.find((r) => r.options.name === "main");
	const view = env.React.mount(page.component, { t: env.t });
	await sleep(200);
	const button = findButton(view.output, "立即更新");
	ok("the incompatible forced path is offered", !!button, button);
	if (button) {
		await button.props.onClick();
		await sleep(150);
		const after = JSON.stringify(view.output);
		ok(
			"the forced overlay reaches the Host",
			JSON.stringify(env.api.overlays) === '[{"name":"dshmarket","version":"1.73.20","force":true}]',
			JSON.stringify(env.api.overlays)
		);
		ok(
			"the forced row shows the localized incompatibility",
			after.includes("立即更新失败：与当前 DSH 版本不兼容"),
			after.slice(0, 2400)
		);
		ok("the incompatible held row stays for a retry", after.includes("dsh-ocu-card-held"), after.slice(0, 2200));
	}
	view.unmount();
}

/* ------------------------------------------------------------------ */
/* Probe leftovers                                                     */
/* ------------------------------------------------------------------ */
for (const marker of ["TEMP-PROBE", "ocu.probe", "__ocuCtx"]) {
	ok("no leftover " + marker, !SRC.includes(marker));
}

const failed = checks.filter((c) => !c.pass);
console.log(failed.length === 0 ? `ALL CHECKS PASSED (${checks.length})` : `${failed.length}/${checks.length} FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
