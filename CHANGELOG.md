# Changelog

## [2.0.1](https://github.com/TuroYT/snowshare/compare/v2.0.0...v2.0.1) (2026-12-25)


### Bug Fixes

* **deps:** patch the vulnerable transitive dependencies ([#465](https://github.com/TuroYT/snowshare/issues/465)) ([906a86d](https://github.com/TuroYT/snowshare/commit/906a86d64293bd947ff00272b7113ae855e67f1b))
* **deps:** update dependency next to v16.5.3 ([#450](https://github.com/TuroYT/snowshare/issues/450)) ([3308141](https://github.com/TuroYT/snowshare/commit/3308141dbe8779b9a0b7b18d8bb1509e250ddd3e))

## [2.0.0](https://github.com/TuroYT/snowshare/compare/v1.5.12...v2.0.0) (2026-12-19)

### ⚠ BREAKING CHANGES

* refuse weak NEXTAUTH_SECRET and default TRUSTED_PROXY_COUNT to 0 (#409)

### Features

* add opt-in end-to-end encryption for pastes and files ([2f905a5](https://github.com/TuroYT/snowshare/commit/2f905a53ba36be166b30d86ea35256de22183125))
* **auth:** store and match e-mail addresses in lowercase ([b5a6eff](https://github.com/TuroYT/snowshare/commit/b5a6effb27f7d5af17eacc1f9b718ec35fc5512c))
* **settings:** encrypt SMTP, S3, captcha and webhook secrets at rest ([0dca788](https://github.com/TuroYT/snowshare/commit/0dca78856bc3773c6ff3d73c4e39b106274d30a8))
* **email:** translate default e-mail templates and pick their language ([#386](https://github.com/TuroYT/snowshare/pull/386)) ([ffe6d49](https://github.com/TuroYT/snowshare/commit/ffe6d490634fe151cd3b47895c1297d02b46984e))

### Bug Fixes

* **deps:** update react monorepo ([#451](https://github.com/TuroYT/snowshare/pull/451)) ([3089344](https://github.com/TuroYT/snowshare/commit/30893449c98d6d878179cc30effdb8f80ec064cf))
* **auth:** revoke API keys on password change and harden 2FA and rate limiting ([#412](https://github.com/TuroYT/snowshare/pull/412)) ([34c3886](https://github.com/TuroYT/snowshare/commit/34c38863eeec9666149609e00ecce6d1ce12096e))
* **admin:** protect last admin and last login method, delete user shares, harden S3 test ([#411](https://github.com/TuroYT/snowshare/pull/411)) ([1ab9069](https://github.com/TuroYT/snowshare/commit/1ab9069243ab7c411362b91a6810f8afed7fb380))
* **test:** raise the Jest timeout to 20 s ([#444](https://github.com/TuroYT/snowshare/pull/444)) ([e5d42b9](https://github.com/TuroYT/snowshare/commit/e5d42b98889a72bb8935c6980659e76c31975176))
* refuse weak NEXTAUTH_SECRET and default TRUSTED_PROXY_COUNT to 0 ([#409](https://github.com/TuroYT/snowshare/pull/409)) ([7871d78](https://github.com/TuroYT/snowshare/commit/7871d78e1fb5679b0eb2688144b60402b314e4c2))
* **i18n:** switch language only after the page has hydrated ([f9fe81c](https://github.com/TuroYT/snowshare/commit/f9fe81c40e528eeb836a7f45d63b4a2c083cb232))
* **e2e:** stop download token renewals 24 hours after the view ([942537d](https://github.com/TuroYT/snowshare/commit/942537da1a12195cda32598dba7c90595de85b35))
* **e2e:** handle large files and review findings ([6f40771](https://github.com/TuroYT/snowshare/commit/6f407715b49737933b778d083763718aa5f12a12))
* **ui:** repair upload retry, drag and drop errors and modal scroll lock ([#416](https://github.com/TuroYT/snowshare/pull/416)) ([bb87bee](https://github.com/TuroYT/snowshare/commit/bb87beeabc737b8c0f2c95e9c74daaad82394a11))
* **upload:** recheck quota after upload, keep bulk paths and chunks valid ([#415](https://github.com/TuroYT/snowshare/pull/415)) ([501c0c9](https://github.com/TuroYT/snowshare/commit/501c0c9b4f73221a10b6ca347c95af307d2483df))
* validate share options and fix range requests ([#414](https://github.com/TuroYT/snowshare/pull/414)) ([aca1885](https://github.com/TuroYT/snowshare/commit/aca18856ac6561e6e627fc942ae381b5b1d6da7b))
* **auth:** key e-mail verification links by the exact stored address ([7ca79b7](https://github.com/TuroYT/snowshare/commit/7ca79b75ff63c6a8a69ab8cd08480c69d4e7a0b7))
* **auth:** try the e-mail as typed before its lowercase form ([7c57422](https://github.com/TuroYT/snowshare/commit/7c57422f8305e9904c82dfee1e8f442aac3f70c0))
* **auth:** look users up by exact e-mail first, never with ILIKE ([5547fc8](https://github.com/TuroYT/snowshare/commit/5547fc8ea3eb4328485981fa2c414cc3c12bf558))
* **settings:** do not log secret values when the legacy upgrade fails ([60ab84f](https://github.com/TuroYT/snowshare/commit/60ab84f6d8709d9e37a958883e45640469ae22cc))
* resolve SonarQube issues and add release-please ([#394](https://github.com/TuroYT/snowshare/pull/394)) ([bc9832b](https://github.com/TuroYT/snowshare/commit/bc9832ba4720b9c5e12ceba54d7f560912e9f4d1))

### Refactoring

* split the functions CodeFactor flags as too complex ([f05c6b2](https://github.com/TuroYT/snowshare/commit/f05c6b2f936a173480a8441bfb1504407ab79a9b))
