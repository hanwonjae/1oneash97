import io
import json
import re
import zipfile
import xml.etree.ElementTree as ET
import numpy as np

DATASETS = {}
HIERARCHY = {
    "basic_to_meta": {},
    "rows": []
}

SHEET_UNITS = {
    "A표_총거래표(생산자)": ("백만원 (생산자가격)", "산업 간 중간거래 및 최종수요·부가가치·총산출 금액표"),
    "A표_수입거래표(생산자)": ("백만원 (생산자가격)", "수입 중간재 및 수입 최종재 배분 금액표"),
    "A표_국산거래표(생산자)": ("백만원 (생산자가격)", "국산 중간재 및 국산 최종재 배분 금액표"),
    "총투입계수(A)": ("무차원 계수 (단위당 투입비중)", "각 부문 총산출 1단위 생산에 투입된 국산+수입 중간재 및 부가가치 비중"),
    "수입투입계수(Am)": ("무차원 계수 (단위당 수입투입비중)", "각 부문 총산출 1단위 생산에 직접 투입된 수입 중간재 비중"),
    "국산투입계수(Ad)": ("무차원 계수 (단위당 국산투입비중)", "각 부문 총산출 1단위 생산에 직접 투입된 국산 중간재 비중"),
    "생산유발계수": ("무차원 계수 (최종수요 1단위당 유발액)", "국산 최종수요 1단위 발생 시 직·간접으로 유발되는 국내 생산액 (Leontief 역행렬)"),
    "수입유발계수": ("무차원 계수 (최종수요 1단위당 유발액)", "국산 최종수요 1단위 발생 시 직·간접으로 유발되는 수입액 (Am · (I - Ad)⁻¹)"),
    "부가가치유발계수": ("무차원 계수 (최종수요 1단위당 유발액)", "국산 최종수요 1단위 발생 시 직·간접으로 창출되는 국내 부가가치 (v̂ · (I - Ad)⁻¹)"),
    "최종수요 항목별 생산유발액": ("백만원 (단, 요약행 9812는 %, 9811은 무차원 계수)", "소비·투자·수출 등 최종수요 항목별 직·간접 생산유발액"),
    "최종수요 항목별 수입유발액": ("백만원 (단, 요약행 9812는 %, 9811은 무차원 계수)", "소비·투자·수출 등 최종수요 항목별 직·간접 수입유발액"),
    "최종수요 항목별 부가가치유발액": ("백만원 (단, 요약행 9812는 %, 9811은 무차원 계수)", "소비·투자·수출 등 최종수요 항목별 직·간접 부가가치유발액"),
}


def _read_xlsx_stdlib(file_bytes):
    """외부 패키지 없이 Python 기본 내장 모듈(zipfile, xml)로 .xlsx 시트를 읽습니다."""
    NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    NS_REL  = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    NS_PKG  = "http://schemas.openxmlformats.org/package/2006/relationships"

    with zipfile.ZipFile(io.BytesIO(file_bytes)) as zf:
        shared_strings = []
        if "xl/sharedStrings.xml" in zf.namelist():
            with zf.open("xl/sharedStrings.xml") as f:
                root = ET.parse(f).getroot()
                for si in root.findall(f"{{{NS_MAIN}}}si"):
                    shared_strings.append("".join(t.text or "" for t in si.iter(f"{{{NS_MAIN}}}t")))

        rid_to_target = {}
        with zf.open("xl/_rels/workbook.xml.rels") as f:
            rels_root = ET.parse(f).getroot()
            for rel in rels_root.findall(f"{{{NS_PKG}}}Relationship"):
                rid = rel.attrib.get("Id")
                target = rel.attrib.get("Target", "")
                if target.startswith("/"):
                    target = target.lstrip("/")
                elif not target.startswith("xl/"):
                    target = "xl/" + target
                rid_to_target[rid] = target

        sheet_names = []
        sheet_targets = []
        with zf.open("xl/workbook.xml") as f:
            wb_root = ET.parse(f).getroot()
            sheets_el = wb_root.find(f"{{{NS_MAIN}}}sheets")
            for sh in sheets_el.findall(f"{{{NS_MAIN}}}sheet"):
                sheet_names.append(sh.attrib["name"])
                sheet_targets.append(rid_to_target[sh.attrib[f"{{{NS_REL}}}id"]])

        col_re = re.compile(r"([A-Z]+)")

        def col_to_idx(col_str):
            idx = 0
            for ch in col_str:
                idx = idx * 26 + (ord(ch) - 64)
            return idx - 1

        sheets_data = {}
        tag_row = f"{{{NS_MAIN}}}row"
        tag_c = f"{{{NS_MAIN}}}c"
        tag_v = f"{{{NS_MAIN}}}v"
        tag_is = f"{{{NS_MAIN}}}is"
        tag_t = f"{{{NS_MAIN}}}t"

        for sname, target in zip(sheet_names, sheet_targets):
            rows_dict = {}
            max_r = -1
            max_c = -1
            with zf.open(target) as f:
                for _, elem in ET.iterparse(f, events=("end",)):
                    if elem.tag == tag_row:
                        r_num = int(elem.attrib.get("r", max_r + 2)) - 1
                        if r_num > max_r:
                            max_r = r_num
                        row_cells = {}
                        c_auto = 0
                        for c_el in elem:
                            if c_el.tag != tag_c:
                                continue
                            ref = c_el.attrib.get("r")
                            if ref:
                                c_idx = col_to_idx(col_re.match(ref).group(1))
                            else:
                                c_idx = c_auto
                            c_auto = c_idx + 1
                            if c_idx > max_c:
                                max_c = c_idx
                            ctype = c_el.attrib.get("t")
                            val = None
                            if ctype == "s":
                                v_el = c_el.find(tag_v)
                                if v_el is not None and v_el.text is not None:
                                    val = shared_strings[int(v_el.text)]
                            elif ctype == "inlineStr":
                                is_el = c_el.find(tag_is)
                                if is_el is not None:
                                    val = "".join(t.text or "" for t in is_el.iter(tag_t))
                            elif ctype == "str":
                                v_el = c_el.find(tag_v)
                                val = v_el.text if v_el is not None else ""
                            elif ctype == "b":
                                v_el = c_el.find(tag_v)
                                val = (v_el.text == "1") if v_el is not None else False
                            elif ctype == "e":
                                val = None
                            else:
                                v_el = c_el.find(tag_v)
                                if v_el is not None and v_el.text is not None:
                                    txt = v_el.text
                                    try:
                                        fval = float(txt)
                                        val = int(fval) if fval.is_integer() and ("." not in txt and "e" not in txt.lower()) else fval
                                    except ValueError:
                                        val = txt
                            if val is not None:
                                row_cells[c_idx] = val
                        rows_dict[r_num] = row_cells
                        elem.clear()

            ncols = max_c + 1 if max_c >= 0 else 0
            dense_rows = []
            for r_idx in range(max_r + 1):
                rcells = rows_dict.get(r_idx)
                if not rcells:
                    dense_rows.append([None] * ncols)
                else:
                    row_arr = [None] * ncols
                    for ci, cv in rcells.items():
                        row_arr[ci] = cv
                    dense_rows.append(row_arr)
            sheets_data[sname] = dense_rows

    return sheet_names, sheets_data


def _clean_str(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).replace("\n", " ").strip()


def _to_float(v):
    if v is None or v == "":
        return 0.0
    try:
        return float(v)
    except (ValueError, TypeError):
        return 0.0


def parse_classification_excel(file_bytes):
    _, sheets = _read_xlsx_stdlib(file_bytes)
    rows = sheets["부문분류"]

    cur_s = ("", "")
    cur_m = ("", "")
    cur_l = ("", "")
    mapping_rows = []
    basic_to_meta = {}

    for r in rows[3:]:
        b_code = _clean_str(r[0]) if len(r) > 0 else ""
        b_name = _clean_str(r[1]) if len(r) > 1 else ""
        if not b_code or b_code.startswith("9"):
            continue
        if len(r) > 3 and r[2] is not None:
            cur_s = (_clean_str(r[2]), _clean_str(r[3]))
        if len(r) > 5 and r[4] is not None:
            cur_m = (_clean_str(r[4]), _clean_str(r[5]))
        if len(r) > 7 and r[6] is not None:
            cur_l = (_clean_str(r[6]), _clean_str(r[7]))

        item = {
            "basic_code": b_code,
            "basic_name": b_name,
            "small_code": cur_s[0],
            "small_name": cur_s[1],
            "medium_code": cur_m[0],
            "medium_name": cur_m[1],
            "large_code": cur_l[0],
            "large_name": cur_l[1],
        }
        mapping_rows.append(item)
        basic_to_meta[b_code] = item

    HIERARCHY["basic_to_meta"] = basic_to_meta
    HIERARCHY["rows"] = mapping_rows
    return json.dumps({"status": "ok", "count": len(mapping_rows)}, ensure_ascii=False)


def parse_io_excel(scale_key, scale_label, file_bytes):
    sheet_names, sheets_data = _read_xlsx_stdlib(file_bytes)
    raw_sheets = {}

    for sname in sheet_names:
        all_rows = sheets_data[sname]
        if len(all_rows) < 7:
            continue

        col_codes = all_rows[4]
        col_names = all_rows[5]
        cols = []
        max_col = max(len(col_codes), len(col_names))
        for j in range(2, max_col):
            cc = _clean_str(col_codes[j]) if j < len(col_codes) else ""
            cn = _clean_str(col_names[j]) if j < len(col_names) else ""
            if not cc and not cn:
                continue
            cols.append({
                "idx": j,
                "code": cc,
                "name": cn,
                "type": "요약·최종수요" if cc.startswith("9") else "산업부문"
            })

        parsed_rows = []
        for i in range(6, len(all_rows)):
            r = all_rows[i]
            rc = _clean_str(r[0]) if len(r) > 0 else ""
            rn = _clean_str(r[1]) if len(r) > 1 else ""
            if not rc and not rn:
                continue
            vals = [_to_float(r[c["idx"]]) if c["idx"] < len(r) else 0.0 for c in cols]
            parsed_rows.append({
                "code": rc,
                "name": rn,
                "type": "요약·분석지표" if rc.startswith("9") else "산업부문",
                "values": vals
            })

        raw_sheets[sname] = {
            "cols": cols,
            "rows": parsed_rows
        }

    ad_sheet = raw_sheets["국산투입계수(Ad)"]
    ind_rows = [r for r in ad_sheet["rows"] if r["type"] == "산업부문"]
    codes = [r["code"] for r in ind_rows]
    names = [r["name"] for r in ind_rows]
    n = len(codes)

    def get_square_matrix(sname):
        sh = raw_sheets[sname]
        mat = np.zeros((n, n), dtype=float)
        for i in range(n):
            mat[i, :] = sh["rows"][i]["values"][:n]
        return mat

    Ad = get_square_matrix("국산투입계수(Ad)")
    Am = get_square_matrix("수입투입계수(Am)")
    A  = get_square_matrix("총투입계수(A)")
    L_sheet = get_square_matrix("생산유발계수")
    M_sheet = get_square_matrix("수입유발계수")
    V_sheet = get_square_matrix("부가가치유발계수")
    Zd = get_square_matrix("A표_국산거래표(생산자)")

    va_row = next(r for r in raw_sheets["총투입계수(A)"]["rows"] if r["code"] == "9690")
    v_vec = np.array(va_row["values"][:n], dtype=float)

    tot_sheet = raw_sheets["A표_총거래표(생산자)"]
    out_col_pos = next(idx for idx, c in enumerate(tot_sheet["cols"]) if c["code"] == "9310")
    X_vec = np.array([tot_sheet["rows"][i]["values"][out_col_pos] for i in range(n)], dtype=float)

    I = np.eye(n)
    L_calc = np.linalg.inv(I - Ad)
    M_calc = Am @ L_calc
    V_calc = v_vec[:, None] * L_calc

    inv_X = np.divide(1.0, X_vec, out=np.zeros_like(X_vec), where=X_vec > 0)
    Bd = inv_X[:, None] * Zd
    G_calc = np.linalg.inv(I - Bd)

    err_A = float(np.max(np.abs(A - (Ad + Am))))
    err_L = float(np.max(np.abs(L_sheet - L_calc)))
    err_M = float(np.max(np.abs(M_sheet - M_calc)))
    err_V = float(np.max(np.abs(V_sheet - V_calc)))
    active = X_vec > 0
    col_sum_err = float(np.max(np.abs((V_calc[:, active].sum(axis=0) + M_calc[:, active].sum(axis=0)) - 1.0)))

    L_sub = L_calc[np.ix_(active, active)]
    mean_col = float(L_sub.sum(axis=0).mean())
    mean_row = float(L_sub.sum(axis=1).mean())

    bl_full = L_calc.sum(axis=0) / mean_col
    fl_full = L_calc.sum(axis=1) / mean_row

    col_means = L_calc.mean(axis=0)
    col_stds = L_calc.std(axis=0)
    cv_b = np.divide(col_stds, col_means, out=np.zeros_like(col_means), where=col_means > 0)

    row_means = L_calc.mean(axis=1)
    row_stds = L_calc.std(axis=1)
    cv_f = np.divide(row_stds, row_means, out=np.zeros_like(row_means), where=row_means > 0)

    DATASETS[scale_key] = {
        "scale_key": scale_key,
        "scale_label": scale_label,
        "n": n,
        "codes": codes,
        "names": names,
        "sheets": raw_sheets,
        "sheet_names": sheet_names,
        "L": L_calc,
        "M": M_calc,
        "V": V_calc,
        "G": G_calc,
        "v_vec": v_vec,
        "X_vec": X_vec,
        "bl": bl_full,
        "fl": fl_full,
        "cv_b": cv_b,
        "cv_f": cv_f,
        "validation": {
            "n_sectors": n,
            "active_sectors": int(active.sum()),
            "err_A": err_A,
            "err_L": err_L,
            "err_M": err_M,
            "err_V": err_V,
            "err_identity_VM1": col_sum_err
        }
    }

    meta = {
        "scale_key": scale_key,
        "scale_label": scale_label,
        "n": n,
        "sheet_names": sheet_names,
        "sectors": [{"code": codes[i], "name": names[i]} for i in range(n)],
        "validation": DATASETS[scale_key]["validation"]
    }
    return json.dumps(meta, ensure_ascii=False)


def get_sheet_rows_meta(scale_key, sheet_name):
    ds = DATASETS[scale_key]
    sh = ds["sheets"][sheet_name]
    rows_meta = [{"idx": i, "code": r["code"], "name": r["name"], "type": r["type"]} for i, r in enumerate(sh["rows"])]
    return json.dumps({"rows": rows_meta}, ensure_ascii=False)


def get_sheet_row_detail(scale_key, sheet_name, row_idx):
    ds = DATASETS[scale_key]
    sh = ds["sheets"][sheet_name]
    row = sh["rows"][int(row_idx)]
    rc = row["code"]

    base_unit, base_desc = SHEET_UNITS.get(sheet_name, ("단위 확인", ""))
    if rc == "9812":
        unit = "퍼센트 (%)"
        desc = "최종수요 항목별 유발액 구성비 합계 (100.0%)"
    elif rc == "9811":
        unit = "무차원 계수 (최종수요 1단위당 유발액)"
        desc = "최종수요 항목별 총유발액 ÷ 해당 최종수요 항목 총액"
    elif rc == "9801":
        unit = "무차원 지수 (전산업 평균 = 1.0)"
        desc = "영향력계수 (후방연쇄효과 지수)"
    elif rc == "9802":
        unit = "무차원 지수 (전산업 평균 = 1.0)"
        desc = "감응도계수 (전방연쇄효과 지수)"
    else:
        unit = base_unit
        desc = base_desc

    cells = []
    for j, col in enumerate(sh["cols"]):
        cc = col["code"]
        cell_unit = "무차원 지수 (평균=1.0)" if cc == "9802" else unit
        cells.append({
            "col_code": cc,
            "col_name": col["name"],
            "col_type": col["type"],
            "value": row["values"][j],
            "unit": cell_unit
        })

    hierarchy_info = None
    if scale_key == "basic" and row["type"] == "산업부문":
        hierarchy_info = HIERARCHY["basic_to_meta"].get(rc)

    return json.dumps({
        "row": {"code": rc, "name": row["name"], "type": row["type"]},
        "unit": unit,
        "desc": desc,
        "hierarchy": hierarchy_info,
        "cells": cells
    }, ensure_ascii=False)


def run_simulation(scale_key, mode, shocks):
    ds = DATASETS[scale_key]
    n = ds["n"]
    code_to_idx = {c: i for i, c in enumerate(ds["codes"])}
    shock_vec = np.zeros(n, dtype=float)

    for s in shocks:
        idx = code_to_idx.get(s["code"])
        if idx is not None:
            shock_vec[idx] += float(s["amount"])

    total_shock = float(shock_vec.sum())
    if mode == "ghosh":
        prod_vec = ds["G"].T @ shock_vec
        va_vec = ds["v_vec"] * prod_vec
        imp_vec = np.zeros(n, dtype=float)
    else:
        prod_vec = ds["L"] @ shock_vec
        va_vec = ds["V"] @ shock_vec
        imp_vec = ds["M"] @ shock_vec

    tot_prod = float(prod_vec.sum())
    tot_va = float(va_vec.sum())
    tot_imp = float(imp_vec.sum())

    rows = []
    for i in range(n):
        rows.append({
            "code": ds["codes"][i],
            "name": ds["names"][i],
            "prod": float(prod_vec[i]),
            "va": float(va_vec[i]),
            "imp": float(imp_vec[i]),
            "share": float((prod_vec[i] / tot_prod * 100.0) if tot_prod > 0 else 0.0)
        })

    rows.sort(key=lambda x: x["prod"], reverse=True)

    return json.dumps({
        "scale_label": ds["scale_label"],
        "mode": mode,
        "total_shock": total_shock,
        "tot_prod": tot_prod,
        "tot_va": tot_va,
        "tot_imp": tot_imp,
        "mult_prod": tot_prod / total_shock if total_shock > 0 else 0.0,
        "mult_va": tot_va / total_shock if total_shock > 0 else 0.0,
        "mult_imp": tot_imp / total_shock if total_shock > 0 else 0.0,
        "rows": rows
    }, ensure_ascii=False)


def get_linkages(scale_key):
    ds = DATASETS[scale_key]
    n = ds["n"]
    items = []
    counts = {"KEY": 0, "FORWARD": 0, "BACKWARD": 0, "INDEPENDENT": 0}

    for i in range(n):
        bl = float(ds["bl"][i])
        fl = float(ds["fl"][i])
        if bl > 1.0 and fl > 1.0:
            stype = "KEY"
            slabel = "핵심 기간산업 (BL>1, FL>1)"
        elif bl <= 1.0 and fl > 1.0:
            stype = "FORWARD"
            slabel = "전방 공급병목산업 (BL≤1, FL>1)"
        elif bl > 1.0 and fl <= 1.0:
            stype = "BACKWARD"
            slabel = "후방 수요견인산업 (BL>1, FL≤1)"
        else:
            stype = "INDEPENDENT"
            slabel = "독립형 산업 (BL≤1, FL≤1)"

        counts[stype] += 1
        items.append({
            "code": ds["codes"][i],
            "name": ds["names"][i],
            "type": stype,
            "type_label": slabel,
            "bl": bl,
            "fl": fl,
            "cv_b": float(ds["cv_b"][i]),
            "cv_f": float(ds["cv_f"][i]),
            "output": float(ds["X_vec"][i])
        })

    return json.dumps({
        "scale_label": ds["scale_label"],
        "counts": counts,
        "items": items
    }, ensure_ascii=False)


def compare_aggregation_bias(basic_code, amount):
    amount = float(amount)
    meta = HIERARCHY["basic_to_meta"].get(basic_code)
    if not meta:
        raise ValueError(f"기본부문 코드 {basic_code}에 대한 상품분류 매핑을 찾을 수 없습니다.")

    targets = [
        ("basic", "기본부문 (380)", meta["basic_code"], meta["basic_name"]),
        ("small", "통합소분류 (165)", meta["small_code"], meta["small_name"]),
        ("medium", "통합중분류 (83)", meta["medium_code"], meta["medium_name"]),
        ("large", "통합대분류 (33)", meta["large_code"], meta["large_name"]),
    ]

    results = []
    base_va_mult = None
    base_prod_mult = None

    for skey, slabel, scode, sname in targets:
        ds = DATASETS[skey]
        idx = ds["codes"].index(scode)
        m_prod = float(ds["L"][:, idx].sum())
        m_va = float(ds["V"][:, idx].sum())
        m_imp = float(ds["M"][:, idx].sum())
        dom_capture = (m_va / (m_va + m_imp) * 100.0) if (m_va + m_imp) > 0 else 0.0

        if skey == "basic":
            base_va_mult = m_va
            base_prod_mult = m_prod

        va_bias_pct = ((m_va - base_va_mult) / base_va_mult * 100.0) if base_va_mult else 0.0
        prod_bias_pct = ((m_prod - base_prod_mult) / base_prod_mult * 100.0) if base_prod_mult else 0.0

        results.append({
            "scale_key": skey,
            "scale_label": slabel,
            "code": scode,
            "name": sname,
            "mult_prod": m_prod,
            "mult_va": m_va,
            "mult_imp": m_imp,
            "dom_capture_pct": dom_capture,
            "amt_prod": m_prod * amount,
            "amt_va": m_va * amount,
            "amt_imp": m_imp * amount,
            "va_bias_pct": va_bias_pct,
            "prod_bias_pct": prod_bias_pct
        })

    return json.dumps({
        "hierarchy": meta,
        "amount": amount,
        "results": results
    }, ensure_ascii=False)
