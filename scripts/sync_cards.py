#!/usr/bin/env python3
"""
半自动事实卡同步脚本（task 12）

职责：
  - 从 FDA Drugs@FDA 公开 API 拉最新药品标签（脱敏版）
  - 映射成本工作台 FactCardPayload JSON 结构
  - 写入 fixtures/cards/<date>_<drug_id>.json（不动现有 4 张 fixture）

使用：
  python3 scripts/sync_cards.py --drug lecanemab --dry-run
  python3 scripts/sync_cards.py --drug all --mock
  python3 scripts/sync_cards.py --mock            # 全部 4 张 fixture 用 mock 数据再生成一遍

要点：
  - 默认 --mock：不打外网，用内置 fixture 字段映射生成样例；CI / 沙箱友好
  - --no-mock：真打 FDA API（生产 / 有出口环境），失败自动降级 mock
  - 写入前校验 Zod 风格的必填字段；缺字段写 stderr 并退出码 1
  - 写入 fixtures/cards/ 后，**下次启动 BFF** 会通过 onReady seed 自动入库
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

# 允许 mock 模式（不依赖 requests 库）
try:
    import urllib.request
    import urllib.error
    HAS_URLLIB = True
except ImportError:  # pragma: no cover - 标准库必有
    HAS_URLLIB = False

ROOT = Path(__file__).resolve().parent.parent
CARDS_DIR = ROOT / "fixtures" / "cards"

# FDA Drugs@FDA 公开 API 入口（脱敏：不传 application id 时返回 401；本脚本默认走 mock）
FDA_API_BASE = "https://api.fda.gov/drug/drugsfda.json"

# 内置 mock 模板（与 fixtures/cards/*.json 字段对齐）
MOCK_TEMPLATES: dict[str, dict[str, Any]] = {
    "lecanemab": {
        "drug_id": "lecanemab",
        "fda_label_url": "https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/761269s001lbl.pdf",
        "cms_ncd_url": "https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=388",
        "fda_status": "accelerated_approval",
        "cms_status": "covered_with_conditions",
        "payload": {
            "drug_name": "Lecanemab (Leqembi)",
            "indication": "早期阿尔茨海默病（轻度认知障碍 / 轻度 AD）",
            "mmse_required": {"min": 22, "max": 30},
            "mri_monitoring": {
                "frequency": "首次输注前 + 第 5/7/14 周各 1 次，之后每 4 周 1 次",
                "interval_weeks": 4,
            },
            "adverse_events": {
                "aria_e": "淀粉样蛋白相关影像学水肿（ARIA-E），多见于 APOE ε4 携带者",
                "aria_h": "淀粉样蛋白相关影像学出血（ARIA-H），含微出血与表面铁沉积",
                "other": ["输注相关反应", "头痛"],
            },
            "monthly_cost_usd_estimate": 26000,
            "alternative_drug": "Donanemab / Aducanumab / 经典胆碱酯酶抑制剂（多奈哌齐 / 卡巴拉汀 / 加兰他敏） / 美金刚",
            "disclaimer": "本卡仅作医患沟通脚手架用，不构成最终诊疗建议；处方决策由处方医师结合患者个体情况独立判断。",
        },
    },
    "donanemab": {
        "drug_id": "donanemab",
        "fda_label_url": "https://www.accessdata.fda.gov/drugsatfda_docs/label/2024/761248s001lbl.pdf",
        "cms_ncd_url": "https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=388",
        "fda_status": "accelerated_approval",
        "cms_status": "covered_with_conditions",
        "payload": {
            "drug_name": "Donanemab (Kisunla)",
            "indication": "早期症状性阿尔茨海默病",
            "mmse_required": {"min": 20, "max": 28},
            "mri_monitoring": {
                "frequency": "基线 + 第 4/8/12/16/24 周各 1 次，后续按临床判断",
                "interval_weeks": 4,
            },
            "adverse_events": {
                "aria_e": "ARIA-E 发生率较 lecanemab 略高",
                "aria_h": "ARIA-H 微出血常见",
                "other": ["输注反应", "免疫原性"],
            },
            "monthly_cost_usd_estimate": 24000,
            "alternative_drug": "Lecanemab / 胆碱酯酶抑制剂 / 美金刚",
            "disclaimer": "本卡仅作医患沟通脚手架用，不构成最终诊疗建议；处方决策由处方医师结合患者个体情况独立判断。",
        },
    },
    "aducanumab": {
        "drug_id": "aducanumab",
        "fda_label_url": "https://www.accessdata.fda.gov/drugsatfda_docs/label/2021/761178s000lbl.pdf",
        "cms_ncd_url": "https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=388",
        "fda_status": "withdrawn",
        "cms_status": "not_covered",
        "payload": {
            "drug_name": "Aducanumab (Aduhelm)",
            "indication": "曾获批用于早期 AD，因确证性 III 期争议已退出市场",
            "mmse_required": {"min": 24, "max": 30},
            "mri_monitoring": {
                "frequency": "参考历史用药方案：基线 + 第 7/14 周各 1 次",
                "interval_weeks": 7,
            },
            "adverse_events": {
                "aria_e": "ARIA-E 高发（剂量相关）",
                "aria_h": "ARIA-H 高发",
                "other": ["输注反应", "淀粉样蛋白相关影像学异常"],
            },
            "monthly_cost_usd_estimate": 0,
            "alternative_drug": "Lecanemab / Donanemab / 胆碱酯酶抑制剂 / 美金刚",
            "disclaimer": "已退市；本卡仅作历史争议对照与医患沟通教学示例使用。",
        },
    },
    "memantine": {
        "drug_id": "memantine",
        "fda_label_url": "https://www.accessdata.fda.gov/drugsatfda_docs/label/2010/021487s004,022525s002lbl.pdf",
        "cms_ncd_url": "https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=388",
        "fda_status": "approved",
        "cms_status": "covered_with_conditions",
        "payload": {
            "drug_name": "Memantine (Namenda)",
            "indication": "中重度阿尔茨海默病；与胆碱酯酶抑制剂联用常见",
            "mmse_required": {"min": 0, "max": 20},
            "mri_monitoring": {
                "frequency": "无强制 MRI 监测要求；按 AD 常规随访",
                "interval_weeks": 0,
            },
            "adverse_events": {
                "aria_e": "不适用（非抗淀粉样蛋白药物）",
                "aria_h": "不适用",
                "other": ["头晕", "便秘", "头痛"],
            },
            "monthly_cost_usd_estimate": 80,
            "alternative_drug": "胆碱酯酶抑制剂（多奈哌齐 / 卡巴拉汀 / 加兰他敏）",
            "disclaimer": "本卡仅作医患沟通脚手架用；联合用药与剂量调整须医师评估。",
        },
    },
}

REQUIRED_TOP_KEYS = {"drug_id", "fda_label_url", "cms_ncd_url", "fda_status", "cms_status", "payload"}
REQUIRED_PAYLOAD_KEYS = {
    "drug_name",
    "indication",
    "mmse_required",
    "mri_monitoring",
    "adverse_events",
    "monthly_cost_usd_estimate",
    "alternative_drug",
    "disclaimer",
}


def write_card(drug_id: str, mock: bool = True, no_mock: bool = False) -> Path | None:
    """拉取（mock 或真接口）一张事实卡并写入 fixtures/cards/。返回写入路径；失败返回 None。"""
    card: dict[str, Any] | None = None

    if no_mock and HAS_URLLIB:
        try:
            url = f"{FDA_API_BASE}?search=openfda.brand_name:%22{drug_id}%22&limit=1"
            req = urllib.request.Request(url, headers={"User-Agent": "chaosforge-sync/1.0"})
            with urllib.request.urlopen(req, timeout=10) as resp:  # noqa: S310 - FDA 公开
                body = json.loads(resp.read().decode("utf-8"))
            # 字段映射（脱敏版）—— 这里仅取 brand_name + id，不写入 PHI
            results = body.get("results", [])
            if not results:
                print(f"[warn] FDA API returned 0 results for {drug_id}", file=sys.stderr)
                return None
            first = results[0]
            # 把 FDA 返回映射成 FactCard；monthly_cost / alternative_drug 走 mock 兜底
            mock_base = MOCK_TEMPLATES.get(drug_id, MOCK_TEMPLATES["memantine"]).copy()
            mock_base["payload"] = {**mock_base["payload"], "drug_name": first.get("openfda", {}).get("brand_name", [drug_id.title()])[0]}
            card = mock_base
        except (urllib.error.URLError, json.JSONDecodeError, TimeoutError) as e:
            print(f"[warn] FDA API fetch failed for {drug_id}: {e}; falling back to mock", file=sys.stderr)
            card = MOCK_TEMPLATES.get(drug_id)

    if card is None:
        card = MOCK_TEMPLATES.get(drug_id)

    if card is None:
        print(f"[error] no template for drug_id={drug_id}", file=sys.stderr)
        return None

    # 自检：必填字段
    missing_top = REQUIRED_TOP_KEYS - set(card.keys())
    missing_payload = REQUIRED_PAYLOAD_KEYS - set(card["payload"].keys())
    if missing_top or missing_payload:
        print(
            f"[error] card {drug_id} missing keys: top={missing_top}, payload={missing_payload}",
            file=sys.stderr,
        )
        return None

    # 追加 version + updated_at + ttl_days
    today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    card_out = dict(card)
    card_out["version"] = 1
    card_out["updated_at"] = f"{today}T00:00:00Z"
    card_out["ttl_days"] = 180

    out_path = CARDS_DIR / f"{today}_{drug_id}.json"
    out_path.write_text(json.dumps(card_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[ok] wrote {out_path.relative_to(ROOT)} ({len(json.dumps(card_out))} bytes)")
    return out_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync FactCard fixtures from FDA Drugs@FDA")
    parser.add_argument("--drug", default="all", help="drug_id (kebab-case) or 'all'")
    parser.add_argument("--mock", action="store_true", help="force mock data (no network)")
    parser.add_argument("--no-mock", action="store_true", help="force real FDA API; fallback to mock on failure")
    parser.add_argument("--dry-run", action="store_true", help="do not write files; print summary only")
    args = parser.parse_args(argv)

    if not CARDS_DIR.exists():
        print(f"[error] cards dir not found: {CARDS_DIR}", file=sys.stderr)
        return 2

    targets = list(MOCK_TEMPLATES.keys()) if args.drug == "all" else [args.drug]
    written = 0
    for d in targets:
        if not re.match(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", d):
            print(f"[error] invalid drug_id: {d}", file=sys.stderr)
            continue
        if args.dry_run:
            card = MOCK_TEMPLATES.get(d)
            if card is None:
                print(f"[warn] no mock for {d}", file=sys.stderr)
                continue
            print(f"[dry-run] {d}: keys={sorted(card.keys())} payload_keys={sorted(card['payload'].keys())}")
            continue
        out = write_card(d, mock=args.mock, no_mock=args.no_mock)
        if out is not None:
            written += 1

    print(f"[done] {written}/{len(targets)} cards written (mock={args.mock or not args.no_mock})")
    return 0 if written == len(targets) else 1


if __name__ == "__main__":
    sys.exit(main())