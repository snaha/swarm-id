# Changelog

## [0.9.0](https://github.com/snaha/swarm-id/compare/sites-v0.8.2...sites-v0.9.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* hold a partition over the account bus, with its state write-once on Swarm ([#1035](https://github.com/snaha/swarm-id/issues/1035))
* nothing on the connect screen is required ([#1092](https://github.com/snaha/swarm-id/issues/1092))
* **lib:** AuthStatus.beeApiUrl is removed.

### Features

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

* **deps:** clear the Dependabot alerts the overrides do not reach ([#1138](https://github.com/snaha/swarm-id/issues/1138)) ([b893c56](https://github.com/snaha/swarm-id/commit/b893c56a807a3a550680c6c814eeee1ec9f18ec4)), closes [#1137](https://github.com/snaha/swarm-id/issues/1137)
* **deps:** clear the ws, terser and minimatch advisories ([#1112](https://github.com/snaha/swarm-id/issues/1112)) ([de36b34](https://github.com/snaha/swarm-id/commit/de36b3409021950d8efb0421bc3084ca9c5a18cc))
* **lib:** a batch the contract no longer holds is gone ([#1156](https://github.com/snaha/swarm-id/issues/1156)) ([eb9cd31](https://github.com/snaha/swarm-id/commit/eb9cd31780e4cce03bade7b5a0075261b1b3bed3)), closes [#1151](https://github.com/snaha/swarm-id/issues/1151)
* **lib:** a device's contexts take turns on its device-state feed ([#1114](https://github.com/snaha/swarm-id/issues/1114)) ([3c0c90c](https://github.com/snaha/swarm-id/commit/3c0c90c27189167ab0aff22e21c598fd70506dbc))
* **lib:** keep a restored session the published state never saw ([#1155](https://github.com/snaha/swarm-id/issues/1155)) ([4b46c0f](https://github.com/snaha/swarm-id/commit/4b46c0f35280bb519b6ea7a6c15e24375c3322c8))
* **lib:** tell an app that the person runs their own Bee node, not where ([#1157](https://github.com/snaha/swarm-id/issues/1157)) ([fce8b30](https://github.com/snaha/swarm-id/commit/fce8b302bb0cbd30881028d3c47263c63ff0a366))
* **ui:** the Product page menu item opens the product page when signed in ([#1164](https://github.com/snaha/swarm-id/issues/1164)) ([cf6698d](https://github.com/snaha/swarm-id/commit/cf6698dca447dcef4f309e4f9f1451306779de81)), closes [#1163](https://github.com/snaha/swarm-id/issues/1163)
