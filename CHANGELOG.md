# Changelog

## [1.67.0](https://github.com/fnetai/cli/compare/v1.66.0...v1.67.0) (2026-12-18)


### Features

* **bpmn:** emit additive flownet:step and flownet:flow YAML payloads ([#337](https://github.com/fnetai/cli/issues/337)) ([#341](https://github.com/fnetai/cli/issues/341)) ([8f85ca1](https://github.com/fnetai/cli/commit/8f85ca1a0df89a2724b4e754d8e381a433d1336d))
* **call/1:** implement call/1 protocol across Bun, Rust, and Python + fbin records & Python launcher (Phase 7.1, [#317](https://github.com/fnetai/cli/issues/317)) ([#327](https://github.com/fnetai/cli/issues/327)) ([8f00b69](https://github.com/fnetai/cli/commit/8f00b697a4c094883b3f64d121c37dc0c6c905ff))
* **flow:** runtime-independent ExprIR, FlowProgramIR, --emit-ir & JS backend hook separation ([#253](https://github.com/fnetai/cli/issues/253) Phase 8a.2) ([#345](https://github.com/fnetai/cli/issues/345)) ([7896aad](https://github.com/fnetai/cli/commit/7896aad1b853ccbb3ca5e23a8bcc766e93f257f9))
* **fnet:** call: bin:&lt;name&gt; caller in Bun flow builder (Phase 7.2, [#317](https://github.com/fnetai/cli/issues/317)) ([#329](https://github.com/fnetai/cli/issues/329)) ([4fd4dbf](https://github.com/fnetai/cli/commit/4fd4dbff37ff3712093535eab96aa4dc6b369151))
* **python:** add --cli-mode http and webhook with h11==0.16.0 hardening (Phase 6.2, [#253](https://github.com/fnetai/cli/issues/253)) ([#303](https://github.com/fnetai/cli/issues/303)) ([13e2207](https://github.com/fnetai/cli/commit/13e2207b17ad774d79e4784264e587b12024c162))
* **python:** add --cli-mode mcp --mcp-transport http Streamable HTTP server (Phase 6.4b, [#253](https://github.com/fnetai/cli/issues/253)) ([#312](https://github.com/fnetai/cli/issues/312)) ([8936992](https://github.com/fnetai/cli/commit/8936992f27bc75f9f0f3d0942fbf8669a3650402))
* **python:** add --cli-mode mcp stdio server (Phase 6.4a, [#253](https://github.com/fnetai/cli/issues/253)) ([#309](https://github.com/fnetai/cli/issues/309)) ([d29184f](https://github.com/fnetai/cli/commit/d29184fc14ea898fb51083ada388a64444b03896))
* **python:** add --cli-mode websocket with websockets==15.0.1 and [#283](https://github.com/fnetai/cli/issues/283) hardening (Phase 6.3, [#253](https://github.com/fnetai/cli/issues/253)) ([#307](https://github.com/fnetai/cli/issues/307)) ([5f192c5](https://github.com/fnetai/cli/commit/5f192c59487cb015bfc4eae286b691c34164422b))
* **python:** add secrets:, output: schema, and PEP 561 types (Phase 6.5, [#253](https://github.com/fnetai/cli/issues/253)) ([#313](https://github.com/fnetai/cli/issues/313)) ([b218b92](https://github.com/fnetai/cli/commit/b218b927784230464945a562aa45f28f4687256f))
* **reference:** add cross-runtime call: bin: showcase (Bun + Rust + Python) ([#332](https://github.com/fnetai/cli/issues/332)) ([f4b246d](https://github.com/fnetai/cli/commit/f4b246d2a304186add65217858399f05fb5709f1))
* **rust:** call: src:/crate:, call: bin: ([#317](https://github.com/fnetai/cli/issues/317)), pipeline: ([#335](https://github.com/fnetai/cli/issues/335)/[#339](https://github.com/fnetai/cli/issues/339)) & native shell: ([#253](https://github.com/fnetai/cli/issues/253) Phase 8b.2) ([#350](https://github.com/fnetai/cli/issues/350)) ([520c9b0](https://github.com/fnetai/cli/commit/520c9b081d586caad99b39f483b14cc5952244d1))
* **rust:** full Rust flow CLI, server modes, MCP resources & fnet create ([#253](https://github.com/fnetai/cli/issues/253) Phase 8c) ([#353](https://github.com/fnetai/cli/issues/353)) ([4b4a003](https://github.com/fnetai/cli/commit/4b4a003d800488448fff951775e8f4ec374096e3))
* **rust:** pretty JSON flow stdout, raw-byte reference twin suite, matrix & docs ([#253](https://github.com/fnetai/cli/issues/253) Phase 8d) ([#355](https://github.com/fnetai/cli/issues/355)) ([4490399](https://github.com/fnetai/cli/commit/4490399dcfb8e638150619626677598099feef3e))
* **rust:** Rust flow compiler backend, literal-safe ExprIR lowering & flow engine ([#253](https://github.com/fnetai/cli/issues/253) Phase 8b.1) ([#349](https://github.com/fnetai/cli/issues/349)) ([0bf89c2](https://github.com/fnetai/cli/commit/0bf89c27d5edae1c19de495cc35d70586dd20b81))


### Bug Fixes

* **bpmn:** attach boundary events to host perimeter with orthogonal waypoints ([#337](https://github.com/fnetai/cli/issues/337)) ([#340](https://github.com/fnetai/cli/issues/340)) ([1f5493a](https://github.com/fnetai/cli/commit/1f5493a07fc0bc5b437359edd2fbb0678115310a))
* **bpmn:** position boundary labels beside circle and route host normal edges orthogonally ([#337](https://github.com/fnetai/cli/issues/337)) ([#343](https://github.com/fnetai/cli/issues/343)) ([efb1ff0](https://github.com/fnetai/cli/commit/efb1ff0c1db939dd2c03f30ec3598dbdeb4f7cfb))
* **bpmn:** preserve single-step try:/except: tasks and attributes inside BPMN SubProcesses ([#331](https://github.com/fnetai/cli/issues/331)) ([#336](https://github.com/fnetai/cli/issues/336)) ([5b1b436](https://github.com/fnetai/cli/commit/5b1b4367ab3c6b2f3c2d6e07e83e03537235c80b))
* **bun:** collect stdin bytes before UTF-8 decoding in pipeline full mode ([#318](https://github.com/fnetai/cli/issues/318)) ([#334](https://github.com/fnetai/cli/issues/334)) ([9d26b32](https://github.com/fnetai/cli/commit/9d26b3256a9fab8016d38d725466445012c8f51e))
* **call-mode:** fix Node fallback stdout, cli.folder resolution, closed-fd1 docs, and InputError parity ([#330](https://github.com/fnetai/cli/issues/330)) ([#333](https://github.com/fnetai/cli/issues/333)) ([04be1af](https://github.com/fnetai/cli/commit/04be1af5a80609a8b1530443fbac94ad5d533eb9))
* **fnet:** harden pipeline descendant tree cleanup ([#338](https://github.com/fnetai/cli/issues/338)) ([#339](https://github.com/fnetai/cli/issues/339)) ([86021b0](https://github.com/fnetai/cli/commit/86021b0383323934ad1bcbcad099ddcd6bbbb82b))
* **fnet:** harden pipeline: flow block (UTF-8, EPIPE, timeout/signals, grandchild drain, stderr, literal binary & ~) ([#335](https://github.com/fnetai/cli/issues/335)) ([2a2c8d3](https://github.com/fnetai/cli/commit/2a2c8d3815c70279f477d9da67605ff9dde8d2bd))
* **pipeline:** defer settle on non-isolated SIGINT/SIGTERM so handleParentSignal runs first ([#342](https://github.com/fnetai/cli/issues/342)) ([4780c21](https://github.com/fnetai/cli/commit/4780c2105a1b15aecfca2adc94b01a0b4300774d))
* **python:** filter local project/sibling modules out of PyPI dependency detection ([#310](https://github.com/fnetai/cli/issues/310)) ([#311](https://github.com/fnetai/cli/issues/311)) ([424f9a9](https://github.com/fnetai/cli/commit/424f9a9a8b5e677e9038e5ef6f1a80c02572e733))
* **python:** use strict JSON parsing and non-finite null serialization in pipeline mode ([#320](https://github.com/fnetai/cli/issues/320)) ([#328](https://github.com/fnetai/cli/issues/328)) ([3d0243e](https://github.com/fnetai/cli/commit/3d0243e4a7c6dd8d6db215761e5d356c425f2223))
* **rust:** decode invalid-UTF-8 secret env values lossily and document flow-nesting limit ([#314](https://github.com/fnetai/cli/issues/314)) ([#316](https://github.com/fnetai/cli/issues/316)) ([5748b6f](https://github.com/fnetai/cli/commit/5748b6f359d1e04fd1e3ae71e5ab9175948a3e8c))
* **rust:** prevent server-mode panics on broken (EPIPE) stderr ([#305](https://github.com/fnetai/cli/issues/305)) ([#315](https://github.com/fnetai/cli/issues/315)) ([f7a4bf8](https://github.com/fnetai/cli/commit/f7a4bf84685c688f4595ce02ba9782260c82c457))


### Code Refactoring

* **flow:** extract runtime-independent flow-frontend and remove dead code ([#253](https://github.com/fnetai/cli/issues/253) Phase 8a.1) ([#344](https://github.com/fnetai/cli/issues/344)) ([2253833](https://github.com/fnetai/cli/commit/2253833b5d9dcccd5613040932e7c99dd318cd93))
