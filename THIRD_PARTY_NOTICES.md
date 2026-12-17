# 第三方许可与来源

## pi-tsgw 3.8.1 · MIT

来源为 npm 上的 `pi-tsgw` 3.8.1。下表所列源文件及 `LICENSE`、`package.json` 已与官方 npm 归档逐字节比对。版权归原许可载明的 pi-tsgw contributors。设计文档的更早来源为发布包 `tsgw-mk-docs/SOURCE.md` 所述的用户授权个人 `mk-docs` 快照，未提供独立发布号。Go 参考资料是随上游发布的中文要点，官方站点只作阅读入口。

- [上游仓库](https://github.com/tossp/pi-tsgw) · [npm 版本记录](https://registry.npmjs.org/pi-tsgw/3.8.1) · [发布归档](https://registry.npmjs.org/pi-tsgw/-/pi-tsgw-3.8.1.tgz)。
- npm `gitHead` 为 `899eee2320286a25302c8f2e40e691e791c1ca2b`。
- 发布归档实测 SHA-512（npm SRI）为 `sha512-VhlX2dJaddlhcw2DDL8/YET89oxIxZsO0A8Bdl1Po6vMHcewcUPjjlcLm7abOrC4H7tStfuUcD53I8Us3RdWpA==`。
- 安装包 `package.json` 的 SHA-256 为 `071e3dafb8cad96a3985b07c5b11476ef58dee8444872eec5e6b0bdc5442a34f`。
- 安装包 `LICENSE` 的 SHA-256 为 `0e42c3c60c68337792e0704283a530ef0c3887a47f5d745469807b6c777fa51b`。

## 改造与运行依赖

| 本包入口 | 改造 | 依赖 |
| --- | --- | --- |
| `toolkit-git-commit` | 将提交范围和分支约定交给项目，保留完整暂存复核、分批提交及回读。移植只读仓库发现脚本，隔离 Git 环境覆盖，核对扫描根，关闭可选锁、fsmonitor 和外部 diff，并限制单次 Git 调用。 | Git。可选 `.mjs` 脚本依赖 Node.js 22+ 的内置模块。 |
| `toolkit-github` | 保留正文文件、对象回读、Contents API 编码和 Actions 升级检查，显式选择主机，版本固定跟随项目。 | 已安装并配置目标主机认证的 `gh`，离线可检查本地记录。 |
| `toolkit-go` | 保留 Go 工程要点和三份参考。JSON 命名和迁移遵循项目契约，保留零值与空值的语义校验。 | 项目支持的 Go 和 `gofmt`，离线可阅读和审查。 |
| `toolkit-design-docs` | 保留全部参考和模板，按项目既有文档结构和授权推进迁移、审查、实施及证据回填。 | Pi 文件工具，验证按项目已有入口。 |
| `toolkit-gitlab` | 本项目独立编写。使用公开 GitLab CLI/REST 及宿主已获准的 GitLab MCP。文档链接供查阅。无第三方文件移植。 | 现有 `glab` 认证或已获准的 GitLab MCP，离线可检查本地配置。 |

全部 Markdown 资源链接相对于所在文件。分发时包含每个技能的完整目录与本通知。更新上游时，重新核对发布归档和资源许可，复核相对路径与授权，再更新两列 SHA-256。

## 文件哈希

`Source` 是上游发布包相对路径，`Destination` 是本仓库相对路径。两列相同时表示逐字节保留。

| Source | Source SHA-256 | Destination | Destination SHA-256 |
| --- | --- | --- | --- |
| `skills/tsgw-git-commit/SKILL.md` | `740491ce68afa60bb4fd78e1a623bc6eece5f02d2f2c39570b34fe1418b6e1ab` | `skills/toolkit-git-commit/SKILL.md` | `1581b7689b6fb4e1d60cbed167631edeaa84f4ae32c5a9d6f48b9f4cafb16251` |
| `skills/tsgw-git-commit/scripts/discover-repos.mjs` | `f81c30463d4b3d8cfa4eb6e3ffc7ae09c8d1aace023f70daedf59c94ecf4d550` | `skills/toolkit-git-commit/scripts/discover-repos.mjs` | `d58298a6888c406c703c77e12e14e16ebc73fd78ec14b1276e2e230ac6b05ebd` |
| `skills/tsgw-github/SKILL.md` | `138ed13a2ef1fb4b7fe20cfc0a26496beb343ffb7dd01510ea3a1b779e1b08d0` | `skills/toolkit-github/SKILL.md` | `f732c14269373ecbb916603e8951bd53103514052f5ca3a2281f42bde783e48d` |
| `skills/tsgw-programmer-go/SKILL.md` | `6ecbcb5c535db1b05c507fa0afa843c1fcfa12d2c63797edb9ac7c108d1ee8c7` | `skills/toolkit-go/SKILL.md` | `843a4e88e577861b185fe46553a65c15f5c1332b3ddbebe22e1f0e1943cc094c` |
| `skills/tsgw-programmer-go/references/UPDATE_GUIDE.md` | `1d9604c930c526c736a833c3f3dabef6c004f8fcfee2f2e0c1319b76a8f1ed4f` | `skills/toolkit-go/references/UPDATE_GUIDE.md` | `95a2df025eadc140b7baa6ec15157ce845c698cd6b4278a8b022bcac733b4623` |
| `skills/tsgw-programmer-go/references/code_review_comments.md` | `070a5eb3e7c0caea68951eaf36e317aceae15b791611a9ed5cc82d514569373b` | `skills/toolkit-go/references/code_review_comments.md` | `a364cb647545374ef67f2edbf93716013573298a3b8d37a760306c12557369f2` |
| `skills/tsgw-programmer-go/references/effective_go.md` | `3c63625b763fdf37401aef38a6b5dc7b924cce91d7de512f2e2e64d436f2a10e` | `skills/toolkit-go/references/effective_go.md` | `d177a4ff739c42cdf307fdbeb4f882b39231331be81c52c1a5f4184e7faa0c9b` |
| `skills/tsgw-mk-docs/SKILL.md` | `e20fb00aa8440abc4515db24e811a870ed0f169cc3fee77dd463b2bcde88a007` | `skills/toolkit-design-docs/SKILL.md` | `8dd8611d6b8e1558e0f39c04497be1f6bb1cb30488d3f16d482bc2e96c14fd89` |
| `skills/tsgw-mk-docs/SOURCE.md` | `23b11ca7f11022ff961d44ac7cc1eabe69d6c05ded0d85f4b1eaf0ba91c74a05` | `skills/toolkit-design-docs/SOURCE.md` | `4c3eb231346181dc7113a95994391258a5f621c30a04b37514b2d1393629844c` |
| `skills/tsgw-mk-docs/assets/000-todo.template.md` | `fd2559f26864881b9e51c926478722b362c07172cee6934c326749849a11e5be` | `skills/toolkit-design-docs/assets/000-todo.template.md` | `fd2559f26864881b9e51c926478722b362c07172cee6934c326749849a11e5be` |
| `skills/tsgw-mk-docs/references/000-terminology.md` | `f34e7c1e17eb3fdf2136b8f352823ae894805b2b3c961ce4fb3e58de4c0dd16c` | `skills/toolkit-design-docs/references/000-terminology.md` | `f34e7c1e17eb3fdf2136b8f352823ae894805b2b3c961ce4fb3e58de4c0dd16c` |
| `skills/tsgw-mk-docs/references/000-todo.md` | `27a8f27cbf8b2ca1e9c1341c9a566f8ba0118fb7d2a6dc81e13234cbac93d75e` | `skills/toolkit-design-docs/references/000-todo.md` | `27a8f27cbf8b2ca1e9c1341c9a566f8ba0118fb7d2a6dc81e13234cbac93d75e` |
| `skills/tsgw-mk-docs/references/a-series/checklist.md` | `d4a4acc1be20265e6b3cbc016de8e2e3d565704002fe86cf165eea67c7063550` | `skills/toolkit-design-docs/references/a-series/checklist.md` | `d4a4acc1be20265e6b3cbc016de8e2e3d565704002fe86cf165eea67c7063550` |
| `skills/tsgw-mk-docs/references/a-series/modules.md` | `a231bf726c9c09e04fa8fa8133069e6c0185ed05db20732dd9fd090bd1879dba` | `skills/toolkit-design-docs/references/a-series/modules.md` | `a231bf726c9c09e04fa8fa8133069e6c0185ed05db20732dd9fd090bd1879dba` |
| `skills/tsgw-mk-docs/references/a-series/overview.md` | `355bd778feff634c90643c58ffec3edf766b63088257ff1725380c6d17313b29` | `skills/toolkit-design-docs/references/a-series/overview.md` | `355bd778feff634c90643c58ffec3edf766b63088257ff1725380c6d17313b29` |
| `skills/tsgw-mk-docs/references/b-series/checklist.md` | `0c88d3589e783e2b1b300f24c44e06c4b5d5fbcd27aff1485b348aa66d5a8bf3` | `skills/toolkit-design-docs/references/b-series/checklist.md` | `0c88d3589e783e2b1b300f24c44e06c4b5d5fbcd27aff1485b348aa66d5a8bf3` |
| `skills/tsgw-mk-docs/references/b-series/modules.md` | `2cb4c160e16fe88d23895fac2647130b98962aa785b9bb75aefee3cfe5b627f2` | `skills/toolkit-design-docs/references/b-series/modules.md` | `2cb4c160e16fe88d23895fac2647130b98962aa785b9bb75aefee3cfe5b627f2` |
| `skills/tsgw-mk-docs/references/b-series/overview.md` | `6d9606773a93b64d1fbfc88526068eca81449839425760acce3638b35632f518` | `skills/toolkit-design-docs/references/b-series/overview.md` | `6d9606773a93b64d1fbfc88526068eca81449839425760acce3638b35632f518` |
| `skills/tsgw-mk-docs/references/c-series/checklist.md` | `e59c7b5245f0c4221b784104f747baf7076e4f78edc59b3839eec90174e098da` | `skills/toolkit-design-docs/references/c-series/checklist.md` | `e59c7b5245f0c4221b784104f747baf7076e4f78edc59b3839eec90174e098da` |
| `skills/tsgw-mk-docs/references/c-series/modules.md` | `d7f4e6ef28c57ba8d19ae0c940074308e9b13b66b44ecbfbb9b408fd6f684700` | `skills/toolkit-design-docs/references/c-series/modules.md` | `d7f4e6ef28c57ba8d19ae0c940074308e9b13b66b44ecbfbb9b408fd6f684700` |
| `skills/tsgw-mk-docs/references/c-series/overview.md` | `b23a066a37186c2a71a79f1279359b7f60fe7ea97c0ad06cb9ea58b9ae2d5d70` | `skills/toolkit-design-docs/references/c-series/overview.md` | `b23a066a37186c2a71a79f1279359b7f60fe7ea97c0ad06cb9ea58b9ae2d5d70` |
| `skills/tsgw-mk-docs/references/design-doc-boundaries.md` | `953217dcdf48a76583e60fcfc2b22104ceb9dcc6e65445e2df8d34059c13e54d` | `skills/toolkit-design-docs/references/design-doc-boundaries.md` | `61a10045d4030fec13361134ce4ec0fd93a9a16c8dc68bb41cb93c84959467c8` |
| 自编 | — | `skills/toolkit-gitlab/SKILL.md` | `9ae852fca80a053e91c02767d4d756845fc1614fffc21da11c652fff0e4814ad` |

## MIT 许可原文

```text
MIT License

Copyright (c) 2026 pi-tsgw contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
