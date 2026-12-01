# bug#81 验收证据与上线核对

- 票面与核查：同批次 `清单.md` 二·#81；队列：`票修队列.md`。
- 修复提交：`df60a9623`（键域 + 中标判定）、`c121f2efb`（评审跟进）。
- 改动面：`apps/api/src/supplier-portal/supplier-portal.service.ts` 的 `assembleOutcomeFacts`（一个函数）+ `my-outcome.spec.ts`。不涉前端、不涉 schema。
- 实演环境：本机 dev 栈，供应商门户 :3004；项目 `DMGY-YQ-2026102901`（邀请招标，已归档，本机唯一有评标结果的已归档项目）。

## 一、修了什么

1. **键域**：评标结果、中标通知书两张表的 `supplierId` 存的是名册行 id（`BidSupplier.id`）。读端此前拿登录供应商的 `Supplier.id` 去比，真实流程生成的数据恒不命中——没有任何供应商能看到「中标」。现先查本人名册行，再按名册行 id 过滤通知书、找「我这一行」。
2. **中标判定**：旧规则是「排名第一 **或** 被推荐」。`recommended` 其实是**中标候选人**标记（最低价类办法与直接采购 1 名，其余评标办法——含邀请招标、公开招标、询比、竞价默认的专家手填——默认 3 名），不等于中标人。键域修对后，第二、三名候选人会显示成中标（`05-…png` 为实测的中间状态）。现改为：本人名册行收到中标通知书，**或**本人结果行排名第一且被推荐且未废标——与通知书投递、公示、合同各读端同一判据。

## 二、实演结果

| 投递人 | 评标结果行 | 修复前 | 修复后 |
|---|---|---|---|
| 成都世纪远景汽车贸易有限公司 | 第 1 名、被推荐、中标通知书已投递 | 已投递 · 未中标；名次、得分、报价都是「—」 | **中标**；中标金额 1.00 万元、我的报价 1.00 万元；详情卡名次 1 |
| 四川弘沣汽车服务有限责任公司 | 第 2 名、被推荐（中标候选人） | 已投递 · 未中标；名次「—」 | 已投递 · 未中标；详情卡名次 2、得分 140、报价 1.00 万元 |
| 自贡市烨友腾隽汽车销售有限公司 | 已投递，无结果行 | 已投递 · 未中标 | 已投递 · 未中标（不变） |

- 「修复前」= 本机 5 行结果数据改回名册行 id 之后、代码未修时的状态，即真实流程形态的数据配旧读端，与票面现象一致。
- 同账号的其余四行（流标 ×2、受邀未投递 ×2）修复前后无变化。
- 「得分 150 / 140」是该夹具结果行的原值（总分 300 / 280），不是换算问题。

## 三、文件索引

| 文件 | 内容 |
|---|---|
| `01-before-list-winner-shown-unawarded.png` | 修复前：第一名的「已完成项目」显示未中标（票面现象） |
| `02-before-detail-result-card.png` | 修复前：同账号详情页结果卡 |
| `01-before-api.json` | 修复前：两个接口的原样返回 |
| `03-after-list-winner-shown-awarded.png` | 修复后：同一页、同一账号 |
| `04-after-detail-result-card.png` | 修复后：同一页结果卡 |
| `03-after-api.json` | 修复后：两个接口的原样返回 |
| `05-found-rank2-candidate-shown-awarded-key-fix-only.png` | 只修键域、未修判中标规则时的中间状态：第二名候选人显示中标（已修） |
| `06-after-rank2-candidate-list.png`、`07-after-rank2-candidate-detail.png`、`06-after-rank2-candidate-api.json` | 修复后：第二名候选人 |
| `08-after-no-result-row-api.json` | 修复后：无结果行的投递人 |
| `09-after-my-bids-completed-tab.png` | 修复后：「我的投标 · 已完成」（与已完成列表同一接口） |

接口：`GET /api/supplier-portal/completed-projects`、`GET /api/supplier-portal/bid-projects/:id/my-outcome`。修复后的截图与接口返回均取自最终代码。

## 四、本机数据操作（2026-12-01）

本机库原有 5 行 `BidEvaluationResult` 的 `supplierId` 是 `Supplier.id`（2026-11-20 那次「按名映射修复本机夹具」手工改写的形态），按用户裁定改回名册行 id：

| 结果行 | 项目 | 改前（`Supplier.id`） | 改后（名册行 id） | 供应商 |
|---|---|---|---|---|
| `cmqhero-er1` | BID-2026-HERO1（评标中） | `cmqc8r60300dpkoek0vhts0uy` | `cmqhero-bs02` | 中科院成都信息技术股份有限公司 |
| `cmqhero-er2` | BID-2026-HERO1（评标中） | `cmqc8r69z0118koeklajoa05a` | `cmqhero-bs01` | 四川水发建设有限公司 |
| `cmqhero-er3` | BID-2026-HERO1（评标中） | `cmqc8r60600dwkoekmgndcoiv` | `cmqhero-bs03` | 四川省通信产业服务有限公司 |
| `cmvtb2q1g011nuu5va8aspdn2` | DMGY-YQ-2026102901（已归档） | `cmv0oqdmm00rjuuq2kolq2r2a` | `cmvt5pbjo04uhuur8q9gs0ef6` | 成都世纪远景汽车贸易有限公司 |
| `cmvtb2q1h011ouu5v9zbxsie8` | DMGY-YQ-2026102901（已归档） | `cmv0obbb000o8uuq254hjkkcw` | `cmvt6fx7m0598uur8qbxdu8dh` | 四川弘沣汽车服务有限责任公司 |

- 做法：事务内先干跑（回滚）、再真执行；改后用只读查询核对（不为名册行 id 的行数 = 0）。
- 回滚材料：`water-erp/backups/bug81-eval-result-rollback-20261201.{sql,before.tsv,map.tsv}`（不入库），整段执行 `.sql` 即回到改前状态。

## 五、其他环境上线前核对

读端只认名册行 id（用户裁定：不兼容两种键）。结果行由真实流程生成的环境**不需要修数据**，上线前跑下面两句确认即可，**都应返回 0**：

```sql
SELECT count(*) AS result_rows_not_roster_id
FROM "BidEvaluationResult" r
WHERE NOT EXISTS (SELECT 1 FROM "BidSupplier" b WHERE b.id = r."supplierId");

SELECT count(*) AS letter_rows_not_roster_id
FROM "AwardLetterDelivery" d
WHERE NOT EXISTS (SELECT 1 FROM "BidSupplier" b WHERE b.id = d."supplierId");
```

第一句不为 0，说明该库的结果行也被手工改成了 `Supplier.id`（与本机 11-20 的操作同类），按下面的语句改回。对不上名册行的（比如名册行已不在）不会被碰到，要先人工看清单：

```sql
BEGIN;
CREATE TEMP TABLE _bug81_map AS
SELECT r.id, r."supplierId" AS old_id, b.id AS new_id, r."supplierName"
FROM "BidEvaluationResult" r
JOIN "BidSupplier" b
  ON b."projectId" = r."projectId"
 AND b."supplierId" = r."supplierId"      -- 现值是 Supplier.id
 AND b."supplierName" = r."supplierName"  -- 名称也须对得上
WHERE NOT EXISTS (SELECT 1 FROM "BidSupplier" x WHERE x.id = r."supplierId");

SELECT * FROM _bug81_map ORDER BY id;     -- ① 先看清单
-- ② 把这一句的输出另存为回滚脚本，再继续
SELECT format('UPDATE "BidEvaluationResult" SET "supplierId" = %L WHERE id = %L;', old_id, id)
FROM _bug81_map ORDER BY id;

UPDATE "BidEvaluationResult" r SET "supplierId" = m.new_id
FROM _bug81_map m WHERE r.id = m.id;      -- ③ 更新行数应等于清单行数
COMMIT;
```

在任何库上执行须经授权；测试环境（禅道报告人所用的库）的数据本次未取，以这两句的结果为准。

## 六、评审

全新上下文的评审子代理两轮，高置信缺陷均为 0。已采纳：判据补「被推荐」、多条名册行取名次最好的一条、三处注释更正。留给用户裁定（均不在本票范围）：

- 供应商画像 `supplier.service.ts`（`won: !!result?.recommended`）与水叮当成交工具 `assistant/tools/award.tool.ts`（列出全部被推荐行）同样把中标候选人当作中标人，建议另开票。——2026-12-01 用户裁定另开票：已立 `81a`（票面见 `../../评审遗留立票-2026-12-01.md` 第二节）。
- 评标结果里没有本人行时（如资格审查未通过、没有结果行），「我的报价」仍显示「—」——双信封投递的报价只在开标解密后回写到 `decryptedPrice`（万元口径）。清单 #81 修复建议第 3 条列为可选项，本次未做。——同日已立 `81b`（同文档第三节）。
