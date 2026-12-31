# Changelog

## [0.10.0](https://github.com/snaha/swarm-id/compare/sites-v0.9.0...sites-v0.10.0) (2026-12-31)


### ⚠ BREAKING CHANGES

* **lib:** `client.feed.createManifest` no longer takes `feedType`.
* **lib:** one tab per browser and batch leads, the others upload on its slots ([#1209](https://github.com/snaha/swarm-id/issues/1209))
* **lib:** every batch is split into lanes, and saved counters are plain rows ([#1199](https://github.com/snaha/swarm-id/issues/1199))
* Bee 2.8.5 or newer is the supported version; older nodes are untested.
* Bee 2.8.4 or newer is required. useWebSocket uploads fail on an older node, and are always direct: deferred: true or a tag with useWebSocket is refused with invalid-request, as pin already was.

### Features

* **lib:** an upload goes on when the tab that leads it closes ([#1212](https://github.com/snaha/swarm-id/issues/1212)) ([d786d4e](https://github.com/snaha/swarm-id/commit/d786d4e6f3e0b77a60139b8ab35cbed73ae02ff5))
* **lib:** one tab per browser and batch leads, the others upload on its slots ([#1209](https://github.com/snaha/swarm-id/issues/1209)) ([0a26e19](https://github.com/snaha/swarm-id/commit/0a26e19689df74105c5224efd5de01716ab96aa0))
* require Bee 2.8.4, on bee-js 14 and core-sdk 2 ([#1140](https://github.com/snaha/swarm-id/issues/1140)) ([7c734f5](https://github.com/snaha/swarm-id/commit/7c734f5c17382678091c4ce2ba5f856af089dddb))


### Bug Fixes

* a drive purchase mined ahead of an equal one no longer runs out of gas ([#1206](https://github.com/snaha/swarm-id/issues/1206)) ([f94fa36](https://github.com/snaha/swarm-id/commit/f94fa36ca09fb713a4495805639bf65f373396d7))
* a drive's "% used" follows app uploads ([#1204](https://github.com/snaha/swarm-id/issues/1204)) ([4727bb8](https://github.com/snaha/swarm-id/commit/4727bb8ca13f48a406a3ab9647d377bbb1ada229))
* a payment covers all the gas its operation needs ([#1232](https://github.com/snaha/swarm-id/issues/1232)) ([7380b3e](https://github.com/snaha/swarm-id/commit/7380b3e0af178b8785a3dfdae2063689eb5f159a))
* count what apps upload in a drive's used share where storage is partitioned ([#1217](https://github.com/snaha/swarm-id/issues/1217)) ([aba12c5](https://github.com/snaha/swarm-id/commit/aba12c57cc3844e05343ade2c38316015c422fca)), closes [#1215](https://github.com/snaha/swarm-id/issues/1215)
* **deps:** take axios 1.23.0 for the baseURL bypass ([#1253](https://github.com/snaha/swarm-id/issues/1253)) ([70f9b2a](https://github.com/snaha/swarm-id/commit/70f9b2a4230e167ab14940b8edce667d8f545bc4))
* **deps:** take core-sdk 2.1.1, which keeps hashing fast on the dev server ([#1198](https://github.com/snaha/swarm-id/issues/1198)) ([7bf3e16](https://github.com/snaha/swarm-id/commit/7bf3e16c0a3d0e44527f48f57e50259976eefa9b))
* **deps:** take parse5 8.1.1 for the surrogate-pair crash ([#1238](https://github.com/snaha/swarm-id/issues/1238)) ([03ec11f](https://github.com/snaha/swarm-id/commit/03ec11f84b37430a3bf0bc20ced97562c8f10685))
* **deps:** take semver 7.8.6 for the range-parsing ReDoS ([#1200](https://github.com/snaha/swarm-id/issues/1200)) ([0570431](https://github.com/snaha/swarm-id/commit/0570431265fa4e01cf53a1b62af326cd8e48f223))
* **deps:** take the fixed domutils, es-toolkit and postcss-selector-parser ([#1240](https://github.com/snaha/swarm-id/issues/1240)) ([f923b97](https://github.com/snaha/swarm-id/commit/f923b97b59a06df27bf13dac9d321ea3e1de24c1))
* **deps:** take the fixed ws and js-yaml ([#1265](https://github.com/snaha/swarm-id/issues/1265)) ([3fea7b4](https://github.com/snaha/swarm-id/commit/3fea7b45338e3c766536c802be9e3d390b6ecbac))
* follow-ups from the lane stack's review ([#1233](https://github.com/snaha/swarm-id/issues/1233)) ([8779823](https://github.com/snaha/swarm-id/commit/8779823e8362737b74c9c3e14462c9c6ff85ad94))
* **lib:** a device that knows of no other writes the first roster slot ([#1196](https://github.com/snaha/swarm-id/issues/1196)) ([c1d8fd3](https://github.com/snaha/swarm-id/commit/c1d8fd31fe7cd73e55db1297d76b33b2eadfdab4))
* **lib:** a feed manifest is always a Sequence one ([#1229](https://github.com/snaha/swarm-id/issues/1229)) ([103de66](https://github.com/snaha/swarm-id/commit/103de66bef92ed6a712e88a58e611d8dd6652ea4)), closes [#1228](https://github.com/snaha/swarm-id/issues/1228)
* **lib:** a handover reads no pointer entry, and a refused read is tried again ([#1173](https://github.com/snaha/swarm-id/issues/1173)) ([d54fe1b](https://github.com/snaha/swarm-id/commit/d54fe1b4dcbe03d7ba86d6fb4658e8709d4278ed))
* **lib:** a partitioned session is saved before its write path is built ([#1221](https://github.com/snaha/swarm-id/issues/1221)) ([a168c9a](https://github.com/snaha/swarm-id/commit/a168c9af01e3c2fdee595ad1cf5416a6f309a269))
* **lib:** do not count a device that has left as holding a partition ([#1255](https://github.com/snaha/swarm-id/issues/1255)) ([ddcc14c](https://github.com/snaha/swarm-id/commit/ddcc14c2bdc197617c06e4712c84825f8747e9bf))
* **lib:** no context resumes a lane below the newest entry its browser remembers ([#1174](https://github.com/snaha/swarm-id/issues/1174)) ([03f6454](https://github.com/snaha/swarm-id/commit/03f64544125aa13471c4dd1696216b8410485b9f))
* **lib:** report the connection only once the client can answer to it ([#1254](https://github.com/snaha/swarm-id/issues/1254)) ([0bf3ccc](https://github.com/snaha/swarm-id/commit/0bf3cccf41b1c657990fa9efcbc4dd8b5f7fbd16))
* **lib:** the state-pointer search waits for a late miss, and for fewer of them ([#1197](https://github.com/snaha/swarm-id/issues/1197)) ([64dbaae](https://github.com/snaha/swarm-id/commit/64dbaaee75d488ea204df4d75b15188f94c16bea))
* **ui:** take svelte-check 4.8.1, which reports errors under TypeScript 6 ([#1227](https://github.com/snaha/swarm-id/issues/1227)) ([3b6ddb5](https://github.com/snaha/swarm-id/commit/3b6ddb5567ab07709f0ba97b41e04c3b95b8fb44))


### Miscellaneous Chores

* require Bee 2.8.5 ([#1211](https://github.com/snaha/swarm-id/issues/1211)) ([af3f6e2](https://github.com/snaha/swarm-id/commit/af3f6e2e18bdfde234c3950b4bf20cb5c1d38523))


### Code Refactoring

* **lib:** every batch is split into lanes, and saved counters are plain rows ([#1199](https://github.com/snaha/swarm-id/issues/1199)) ([9aae562](https://github.com/snaha/swarm-id/commit/9aae562ce4bcd492188684da56b198e5d5dc12ca))

## [0.9.0](https://github.com/snaha/swarm-id/compare/sites-v0.8.2...sites-v0.9.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* hold a partition over the account bus, with its state write-once on Swarm ([#1035](https://github.com/snaha/swarm-id/issues/1035))
* nothing on the connect screen is required ([#1092](https://github.com/snaha/swarm-id/issues/1092))
* **lib:** AuthStatus.beeApiUrl is removed.
* **lib:** the keys the sync feeds exposed are rotated ([GHSA-6fh9-7572-rmf9](https://github.com/snaha/swarm-id/security/advisories/GHSA-6fh9-7572-rmf9)): the Swarm encryption key, and with it the backup signer that owns every feed, the postage signer keys and the app secrets. Sync feeds, app secrets and drives from 0.8.x are not carried over. Reload every open identity tab after the upgrade: code from before reads the new accounts document as empty and erases it on its next write.
* **lib:** an encrypted SOC's chunk key is bound to its address, so one written by 0.8.x is not read.

### Features

* ask Relay for quotes through our server, on quote API v3 ([#1181](https://github.com/snaha/swarm-id/issues/1181)) ([1962204](https://github.com/snaha/swarm-id/commit/1962204e975a2bc6dd5534f4a29a46321643306b))
* hold a partition over the account bus, with its state write-once on Swarm ([#1035](https://github.com/snaha/swarm-id/issues/1035)) ([af6271b](https://github.com/snaha/swarm-id/commit/af6271bd6bafb97d1712025d8be0d5f79315c807))
* lay out the permissions page in sections, in the app's own words ([#1095](https://github.com/snaha/swarm-id/issues/1095)) ([8371b31](https://github.com/snaha/swarm-id/commit/8371b31d50be5dad1ba4647a698b9517bf17f660))
* **lib:** erasure-coded uploads with a per-write redundancy level ([#1069](https://github.com/snaha/swarm-id/issues/1069)) ([e7dac0b](https://github.com/snaha/swarm-id/commit/e7dac0b06aa5ce512504b04bc5d0bbfcd118f83c)), closes [#928](https://github.com/snaha/swarm-id/issues/928)
* **lib:** group SwarmIdClient's Bee operations in bee-js 13's namespaces ([#1141](https://github.com/snaha/swarm-id/issues/1141)) ([6b0fdec](https://github.com/snaha/swarm-id/commit/6b0fdec3839a7ba0862e76670948ea154af547af))
* **lib:** stream uploads and downloads across the iframe ([#1043](https://github.com/snaha/swarm-id/issues/1043)) ([866f2a1](https://github.com/snaha/swarm-id/commit/866f2a197b041aef82cb9aff482d8fbdc2ae5fc6))
* nothing on the connect screen is required ([#1092](https://github.com/snaha/swarm-id/issues/1092)) ([958a4e1](https://github.com/snaha/swarm-id/commit/958a4e1b7632e58b4f14741cc68c6f684878a67f))
* offer the app's own storage on the connect screen ([#1108](https://github.com/snaha/swarm-id/issues/1108)) ([96c65d7](https://github.com/snaha/swarm-id/commit/96c65d799b2e97a0d609532627c6c1c0867eb2fc))
* the app page's storage and permissions sections ([#1110](https://github.com/snaha/swarm-id/issues/1110)) ([1153011](https://github.com/snaha/swarm-id/commit/1153011f873bd011fe9c91a636e92273cd62f53f))
* **ui:** warn before changing network settings ([#1088](https://github.com/snaha/swarm-id/issues/1088)) ([977e34f](https://github.com/snaha/swarm-id/commit/977e34f6d59ddfa8eadd0294e760b698500c6dd3))


### Bug Fixes

* **lib:** encrypt the sync feed updates, and rotate the keys they exposed ([GHSA-6fh9-7572-rmf9](https://github.com/snaha/swarm-id/security/advisories/GHSA-6fh9-7572-rmf9)) ([ffe7302](https://github.com/snaha/swarm-id/commit/ffe7302fb))
* **lib:** bind an encrypted SOC's chunk key to its address ([ffe7302](https://github.com/snaha/swarm-id/commit/ffe7302fb))
* **lib:** the device-state feed carries no app secret ([ffe7302](https://github.com/snaha/swarm-id/commit/ffe7302fb))
* **lib:** check a roster slot read from /soc against its signature ([ffe7302](https://github.com/snaha/swarm-id/commit/ffe7302fb))
* **deps:** clear the css-what advisories ([#1180](https://github.com/snaha/swarm-id/issues/1180)) ([24dc829](https://github.com/snaha/swarm-id/commit/24dc829ed304fe5890fc6825930c3411dd6f50cd))
* **deps:** clear the Dependabot alerts the overrides do not reach ([#1138](https://github.com/snaha/swarm-id/issues/1138)) ([b893c56](https://github.com/snaha/swarm-id/commit/b893c56a807a3a550680c6c814eeee1ec9f18ec4)), closes [#1137](https://github.com/snaha/swarm-id/issues/1137)
* **deps:** clear the ws, terser and minimatch advisories ([#1112](https://github.com/snaha/swarm-id/issues/1112)) ([de36b34](https://github.com/snaha/swarm-id/commit/de36b3409021950d8efb0421bc3084ca9c5a18cc))
* **lib:** a batch the contract no longer holds is gone ([#1156](https://github.com/snaha/swarm-id/issues/1156)) ([eb9cd31](https://github.com/snaha/swarm-id/commit/eb9cd31780e4cce03bade7b5a0075261b1b3bed3)), closes [#1151](https://github.com/snaha/swarm-id/issues/1151)
* **lib:** a device's contexts take turns on its device-state feed ([#1114](https://github.com/snaha/swarm-id/issues/1114)) ([3c0c90c](https://github.com/snaha/swarm-id/commit/3c0c90c27189167ab0aff22e21c598fd70506dbc))
* **lib:** a handed-over lane resumes from the entry its holder names ([#1170](https://github.com/snaha/swarm-id/issues/1170)) ([91ae18d](https://github.com/snaha/swarm-id/commit/91ae18d9bc05d7edc8beec4c31a335fb60b74763))
* **lib:** an adopted sign-out keeps its own date ([#1167](https://github.com/snaha/swarm-id/issues/1167)) ([f9c56c9](https://github.com/snaha/swarm-id/commit/f9c56c9c8ea6a291e227e4ef61b90080d635694b))
* **lib:** an upload is acknowledged once the room knows its entry ([#1171](https://github.com/snaha/swarm-id/issues/1171)) ([1cf0971](https://github.com/snaha/swarm-id/commit/1cf0971b64f5a2fcb36a82b3ac3ecd0396459755))
* **lib:** follow a drive's depth from the chain in the dApp session ([#1019](https://github.com/snaha/swarm-id/issues/1019)) ([ca4e855](https://github.com/snaha/swarm-id/commit/ca4e855b93e10519ebd74eceece4144fd4ac2b8b))
* **lib:** keep a restored session the published state never saw ([#1155](https://github.com/snaha/swarm-id/issues/1155)) ([4b46c0f](https://github.com/snaha/swarm-id/commit/4b46c0f35280bb519b6ea7a6c15e24375c3322c8))
* **lib:** tell an app that the person runs their own Bee node, not where ([#1157](https://github.com/snaha/swarm-id/issues/1157)) ([fce8b30](https://github.com/snaha/swarm-id/commit/fce8b302bb0cbd30881028d3c47263c63ff0a366))
* **lib:** the sync read limit covers the public gateway's slow misses ([#1168](https://github.com/snaha/swarm-id/issues/1168)) ([f21c2eb](https://github.com/snaha/swarm-id/commit/f21c2eb684fbb395e80a1ec9d33fa2885bc04cf0))
* **ui:** the Product page menu item opens the product page when signed in ([#1164](https://github.com/snaha/swarm-id/issues/1164)) ([cf6698d](https://github.com/snaha/swarm-id/commit/cf6698dca447dcef4f309e4f9f1451306779de81)), closes [#1163](https://github.com/snaha/swarm-id/issues/1163)
