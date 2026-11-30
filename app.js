const worker = new Worker("./worker.js");
let reqSeq = 0;
const pending = new Map();

const state = {
  loaded: false,
  metas: null,
  expRowsMeta: [],
  expCurrentDetail: null,
  simBasket: [],
  simLastResult: null,
  lnkItems: [],
  aggLastResult: null
};

function callWorker(action, payload = {}) {
  const id = ++reqSeq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, action, payload });
  });
}

worker.onmessage = (e) => {
  const data = e.data;
  if (data.type === "progress") {
    document.getElementById("status").textContent = data.message;
    return;
  }
  const handler = pending.get(data.id);
  if (!handler) return;
  pending.delete(data.id);
  if (data.ok) handler.resolve(data.result);
  else handler.reject(new Error(data.error));
};

function fmtNum(val, digits = 0) {
  if (val === null || val === undefined || Number.isNaN(val)) return "-";
  return Number(val).toLocaleString("ko-KR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function downloadCSV(filename, headers, rows) {
  const escapeCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [headers.map(escapeCell).join(",")];
  for (const r of rows) {
    lines.push(r.map(escapeCell).join(","));
  }
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// 탭 전환
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => (p.hidden = true));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).hidden = false;
  });
});

// 전체 데이터 로드
document.getElementById("load-all").addEventListener("click", async () => {
  const btn = document.getElementById("load-all");
  const badge = document.getElementById("engine-badge");
  const status = document.getElementById("status");

  btn.disabled = true;
  badge.className = "badge badge-loading";
  badge.textContent = "로딩 중";

  try {
    const metas = await callWorker("load_all");
    state.loaded = true;
    state.metas = metas;

    badge.className = "badge badge-ready";
    badge.textContent = "분석 준비 완료";
    status.textContent = "2023년 투입산출표 4대 분류체계(380·165·83·33부문) 및 상품분류 계층표 로딩이 완료되었습니다.";

    // 검증 결과 포맷팅
    const lines = ["[2023년 연장 투입산출표 4대 분류체계 수리경제학 항등식 검증]"];
    for (const key of ["basic", "small", "medium", "large"]) {
      const m = metas[key];
      const v = m.validation;
      lines.push(
        `• ${m.scale_label} (유효부문 ${v.active_sectors}/${v.n_sectors}): ` +
        `max|A-(Ad+Am)|=${v.err_A.toExponential(2)}, ` +
        `max|L-(I-Ad)⁻¹|=${v.err_L.toExponential(2)}, ` +
        `max|M-AmL|=${v.err_M.toExponential(2)}, ` +
        `max|V-v̂L|=${v.err_V.toExponential(2)}, ` +
        `max|(V'1+M'1)-1|=${v.err_identity_VM1.toExponential(2)}`
      );
    }
    document.getElementById("validation").textContent = lines.join("\n");

    // 입력 컨트롤 활성화
    document.querySelectorAll("select:disabled, input:disabled, button:disabled").forEach((el) => {
      if (el.id !== "load-all") el.disabled = false;
    });
    btn.textContent = "자료 다시 불러오기";
    btn.disabled = false;

    await initExplorer();
    initSimulatorSectors();
    await initLinkages();
    initAggregationSectors();
  } catch (err) {
    badge.className = "badge badge-error";
    badge.textContent = "오류 발생";
    status.textContent = `로딩 실패: ${err.message}`;
    btn.disabled = false;
  }
});

/* ================= 모듈 1: 원자료 탐색기 ================= */
async function initExplorer() {
  const scaleKey = document.getElementById("exp-scale").value;
  const meta = state.metas[scaleKey];
  const sheetSel = document.getElementById("exp-sheet");
  sheetSel.innerHTML = meta.sheet_names.map((s) => `<option value="${s}">${s}</option>`).join("");
  await refreshExplorerRows();
}

async function refreshExplorerRows() {
  const scaleKey = document.getElementById("exp-scale").value;
  const sheetName = document.getElementById("exp-sheet").value;
  const res = await callWorker("get_sheet_rows_meta", { scaleKey, sheetName });
  state.expRowsMeta = res.rows;
  renderExplorerRowOptions();
}

function renderExplorerRowOptions() {
  const kw = document.getElementById("exp-row-search").value.trim().toLowerCase();
  const rowSel = document.getElementById("exp-row");
  const filtered = state.expRowsMeta.filter(
    (r) => !kw || r.code.toLowerCase().includes(kw) || r.name.toLowerCase().includes(kw)
  );
  rowSel.innerHTML = filtered
    .map((r) => `<option value="${r.idx}">[${r.type}] ${r.code} · ${r.name}</option>`)
    .join("");
  if (filtered.length > 0) {
    renderExplorerDetail();
  }
}

async function renderExplorerDetail() {
  const scaleKey = document.getElementById("exp-scale").value;
  const sheetName = document.getElementById("exp-sheet").value;
  const rowIdx = document.getElementById("exp-row").value;
  if (rowIdx === "") return;

  const detail = await callWorker("get_sheet_row_detail", { scaleKey, sheetName, rowIdx });
  state.expCurrentDetail = detail;

  document.getElementById("exp-unit-badge").textContent = `적용 단위: ${detail.unit}`;
  document.getElementById("exp-unit-desc").textContent = detail.desc;

  const hBox = document.getElementById("exp-hierarchy-box");
  if (detail.hierarchy) {
    const h = detail.hierarchy;
    hBox.hidden = false;
    hBox.innerHTML =
      `<strong>상품분류 계층 소속:</strong> ` +
      `기본부문 <code>${h.basic_code}</code> ${h.basic_name} → ` +
      `소분류 <code>${h.small_code}</code> ${h.small_name} → ` +
      `중분류 <code>${h.medium_code}</code> ${h.medium_name} → ` +
      `대분류 <code>${h.large_code}</code> ${h.large_name}`;
  } else {
    hBox.hidden = true;
  }

  renderExplorerCellsTable();
}

function renderExplorerCellsTable() {
  const detail = state.expCurrentDetail;
  if (!detail) return;
  const colKw = document.getElementById("exp-col-search").value.trim().toLowerCase();
  const tbody = document.getElementById("exp-cells");
  const isCoeff = detail.unit.includes("계수") || detail.unit.includes("지수");
  const digits = isCoeff ? 6 : 2;

  const rowsHtml = detail.cells
    .filter((c) => !colKw || c.col_code.toLowerCase().includes(colKw) || c.col_name.toLowerCase().includes(colKw))
    .map((c) => {
      const tag = c.col_type === "산업부문"
        ? `<span class="tag-row-ind">산업부문</span>`
        : `<span class="tag-row-sum">요약·최종수요</span>`;
      return `<tr>
        <td><code>${c.col_code}</code></td>
        <td>${tag}</td>
        <td>${c.col_name}</td>
        <td class="num">${fmtNum(c.value, digits)}</td>
        <td>${c.unit}</td>
      </tr>`;
    })
    .join("");

  document.getElementById("exp-caption").textContent =
    `[${detail.row.type}] ${detail.row.code} ${detail.row.name} — 열별 연결 내역`;
  tbody.innerHTML = rowsHtml;
}

document.getElementById("exp-scale").addEventListener("change", initExplorer);
document.getElementById("exp-sheet").addEventListener("change", refreshExplorerRows);
document.getElementById("exp-row-search").addEventListener("input", renderExplorerRowOptions);
document.getElementById("exp-row").addEventListener("change", renderExplorerDetail);
document.getElementById("exp-col-search").addEventListener("input", renderExplorerCellsTable);
document.getElementById("exp-download").addEventListener("click", () => {
  if (!state.expCurrentDetail) return;
  const d = state.expCurrentDetail;
  downloadCSV(
    `IO2023_${d.row.code}_${d.row.name}.csv`,
    ["열코드", "열구분", "열이름", "원자료값", "단위"],
    d.cells.map((c) => [c.col_code, c.col_type, c.col_name, c.value, c.unit])
  );
});

/* ================= 모듈 2: 수요·공급 시뮬레이터 ================= */
function initSimulatorSectors() {
  const scaleKey = document.getElementById("sim-scale").value;
  const kw = document.getElementById("sim-sector-search").value.trim().toLowerCase();
  const sectors = state.metas[scaleKey].sectors.filter(
    (s) => !kw || s.code.toLowerCase().includes(kw) || s.name.toLowerCase().includes(kw)
  );
  document.getElementById("sim-sector").innerHTML = sectors
    .map((s) => `<option value="${s.code}">${s.code} · ${s.name}</option>`)
    .join("");
}

document.getElementById("sim-scale").addEventListener("change", () => {
  state.simBasket = [];
  renderBasket();
  initSimulatorSectors();
});
document.getElementById("sim-sector-search").addEventListener("input", initSimulatorSectors);

document.getElementById("sim-preset").addEventListener("change", (e) => {
  const val = e.target.value;
  if (!val) return;
  document.getElementById("sim-scale").value = "basic";
  initSimulatorSectors();
  const presetMap = {
    ev_transition: [{ code: "4012", name: "전기승용차", amount: 1000000 }],
    ice_car: [{ code: "4011", name: "승용차", amount: 1000000 }],
    ai_sw: [{ code: "6212", name: "소프트웨어 개발 공급", amount: 1000000 }],
    semi_equip: [{ code: "3941", name: "반도체 제조용 기계", amount: 1000000 }]
  };
  state.simBasket = presetMap[val] || [];
  renderBasket();
});

document.getElementById("sim-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const scaleKey = document.getElementById("sim-scale").value;
  const code = document.getElementById("sim-sector").value;
  const amount = parseFloat(document.getElementById("sim-amount").value);
  if (!code || !(amount > 0)) return;
  const sec = state.metas[scaleKey].sectors.find((s) => s.code === code);
  const existing = state.simBasket.find((b) => b.code === code);
  if (existing) existing.amount += amount;
  else state.simBasket.push({ code, name: sec ? sec.name : code, amount });
  renderBasket();
});

function renderBasket() {
  const ul = document.getElementById("sim-basket");
  ul.innerHTML = state.simBasket
    .map(
      (item, idx) =>
        `<li class="basket-item">${item.code} ${item.name}: +${fmtNum(item.amount, 0)}백만원 ` +
        `<button type="button" data-idx="${idx}" title="삭제">×</button></li>`
    )
    .join("");
  ul.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.simBasket.splice(Number(btn.dataset.idx), 1);
      renderBasket();
    });
  });
}

document.getElementById("sim-clear").addEventListener("click", () => {
  state.simBasket = [];
  renderBasket();
  document.getElementById("sim-results").hidden = true;
  document.getElementById("sim-status").textContent = "시나리오를 비웠습니다.";
});

document.getElementById("sim-run").addEventListener("click", async () => {
  if (state.simBasket.length === 0) {
    document.getElementById("sim-status").textContent = "먼저 시나리오에 산업과 충격 금액을 추가하세요.";
    return;
  }
  const scaleKey = document.getElementById("sim-scale").value;
  const mode = document.getElementById("sim-mode").value;
  const res = await callWorker("run_simulation", { scaleKey, mode, shocks: state.simBasket });
  state.simLastResult = res;

  document.getElementById("sim-results").hidden = false;
  document.getElementById("sim-status").textContent =
    `${res.scale_label} · ${mode === "leontief" ? "수요견인(Leontief)" : "공급병목(Ghosh)"} 분석 완료`;

  document.getElementById("sim-cards").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">총 투입 충격 규모</div>
      <div class="kpi-val">${fmtNum(res.total_shock, 0)} 백만원</div>
      <div class="kpi-sub">${fmtNum(res.total_shock / 1000000, 3)} 조 원</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">총 생산유발액 (승수: ${res.mult_prod.toFixed(4)})</div>
      <div class="kpi-val">${fmtNum(res.tot_prod, 0)} 백만원</div>
      <div class="kpi-sub">충격 1단위당 ${res.mult_prod.toFixed(4)}배 유발</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">총 부가가치유발액 (승수: ${res.mult_va.toFixed(4)})</div>
      <div class="kpi-val">${fmtNum(res.tot_va, 0)} 백만원</div>
      <div class="kpi-sub">국내 부가가치 귀착 비중 ${(res.mult_va * 100).toFixed(2)}%</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">총 수입유발액 (승수: ${res.mult_imp.toFixed(4)})</div>
      <div class="kpi-val">${fmtNum(res.tot_imp, 0)} 백만원</div>
      <div class="kpi-sub">${mode === "ghosh" ? "공급주도 모형은 수입유발 미산출" : `해외 유출 비중 ${(res.mult_imp * 100).toFixed(2)}%`}</div>
    </div>
  `;

  const top15 = res.rows.slice(0, 15);
  const maxProd = top15.length > 0 ? top15[0].prod : 1;
  document.getElementById("sim-bars").innerHTML = top15
    .map((r) => {
      const pct = maxProd > 0 ? (r.prod / maxProd) * 100 : 0;
      return `<div class="bar-row">
        <div class="bar-label" title="${r.code} ${r.name}">${r.code} ${r.name}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="bar-val">${fmtNum(r.prod, 1)}</div>
      </div>`;
    })
    .join("");

  document.getElementById("sim-rows").innerHTML = res.rows
    .map(
      (r, i) => `<tr>
        <td>${i + 1}</td>
        <td><code>${r.code}</code></td>
        <td>${r.name}</td>
        <td class="num">${fmtNum(r.prod, 2)}</td>
        <td class="num">${fmtNum(r.va, 2)}</td>
        <td class="num">${fmtNum(r.imp, 2)}</td>
        <td class="num">${r.share.toFixed(2)}%</td>
      </tr>`
    )
    .join("");
});

document.getElementById("sim-download").addEventListener("click", () => {
  if (!state.simLastResult) return;
  const r = state.simLastResult;
  downloadCSV(
    `IO2023_Simulation_${r.mode}.csv`,
    ["산업코드", "산업명", "생산유발액(백만원)", "부가가치유발액(백만원)", "수입유발액(백만원)", "생산기여비중(%)"],
    r.rows.map((x) => [x.code, x.name, x.prod, x.va, x.imp, x.share])
  );
});

/* ================= 모듈 3: 전후방 연쇄효과 & 4사분면 매핑 ================= */
async function initLinkages() {
  const scaleKey = document.getElementById("lnk-scale").value;
  const data = await callWorker("get_linkages", { scaleKey });
  state.lnkItems = data.items;

  document.getElementById("lnk-summary-cards").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">핵심 기간산업 (BL&gt;1, FL&gt;1)</div>
      <div class="kpi-val">${data.counts.KEY}개</div>
      <div class="kpi-sub">전·후방 파급력이 모두 평균 상회</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">전방 공급병목산업 (BL≤1, FL&gt;1)</div>
      <div class="kpi-val">${data.counts.FORWARD}개</div>
      <div class="kpi-sub">타 산업의 핵심 중간투입재 공급</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">후방 수요견인산업 (BL&gt;1, FL≤1)</div>
      <div class="kpi-val">${data.counts.BACKWARD}개</div>
      <div class="kpi-sub">최종재 조립·하청 생태계 견인</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">독립형 산업 (BL≤1, FL≤1)</div>
      <div class="kpi-val">${data.counts.INDEPENDENT}개</div>
      <div class="kpi-sub">자체 부가가치·최종소비 중심</div>
    </div>
  `;

  renderLinkagesView();
}

function renderLinkagesView() {
  const fType = document.getElementById("lnk-filter-type").value;
  const kw = document.getElementById("lnk-search").value.trim().toLowerCase();

  const filtered = state.lnkItems.filter((item) => {
    const matchType = fType === "ALL" || item.type === fType;
    const matchKw = !kw || item.code.toLowerCase().includes(kw) || item.name.toLowerCase().includes(kw);
    return matchType && matchKw;
  });

  // SVG 4사분면 산점도 생성
  const W = 760, H = 400, PAD = 48;
  const maxX = Math.max(2.0, ...filtered.map((d) => d.bl));
  const maxY = Math.max(2.5, ...filtered.map((d) => d.fl));
  const toX = (bl) => PAD + (Math.min(bl, maxX) / maxX) * (W - 2 * PAD);
  const toY = (fl) => H - PAD - (Math.min(fl, maxY) / maxY) * (H - 2 * PAD);
  const x1 = toX(1.0);
  const y1 = toY(1.0);

  const colorMap = {
    KEY: "#b91c1c",
    FORWARD: "#d97706",
    BACKWARD: "#1d4ed8",
    INDEPENDENT: "#64748b"
  };

  const circles = filtered
    .map((d) => {
      const cx = toX(d.bl);
      const cy = toY(d.fl);
      const showLabel = d.bl > 1.2 || d.fl > 1.4 || filtered.length <= 40;
      return `<g>
        <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="${colorMap[d.type]}" fill-opacity="0.82">
          <title>${d.code} ${d.name} | BL=${d.bl.toFixed(3)}, FL=${d.fl.toFixed(3)}</title>
        </circle>
        ${showLabel ? `<text x="${(cx + 6).toFixed(1)}" y="${(cy + 3).toFixed(1)}" font-size="10" fill="#1e293b">${d.name}</text>` : ""}
      </g>`;
    })
    .join("");

  document.getElementById("lnk-svg-wrap").innerHTML = `
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="max-width:100%; background:#fafcff; border:1px solid #e2e8f0; border-radius:8px;">
      <line x1="${PAD}" y1="${H - PAD}" x2="${W - PAD}" y2="${H - PAD}" stroke="#94a3b8" />
      <line x1="${PAD}" y1="${PAD}" x2="${PAD}" y2="${H - PAD}" stroke="#94a3b8" />
      <line x1="${x1.toFixed(1)}" y1="${PAD}" x2="${x1.toFixed(1)}" y2="${H - PAD}" stroke="#ef4444" stroke-dasharray="5,4" />
      <line x1="${PAD}" y1="${y1.toFixed(1)}" x2="${W - PAD}" y2="${y1.toFixed(1)}" stroke="#ef4444" stroke-dasharray="5,4" />
      <text x="${W - PAD - 130}" y="${PAD + 14}" font-size="11" font-weight="700" fill="#b91c1c">Ⅰ. 핵심 기간산업 (BL&gt;1, FL&gt;1)</text>
      <text x="${PAD + 10}" y="${PAD + 14}" font-size="11" font-weight="700" fill="#d97706">Ⅱ. 전방 공급병목 (FL&gt;1)</text>
      <text x="${W - PAD - 130}" y="${H - PAD - 10}" font-size="11" font-weight="700" fill="#1d4ed8">Ⅳ. 후방 수요견인 (BL&gt;1)</text>
      <text x="${W / 2 - 60}" y="${H - 12}" font-size="12" font-weight="700" fill="#334155">영향력계수 (BL, 기준=1.0)</text>
      <text x="14" y="${H / 2}" font-size="12" font-weight="700" fill="#334155" transform="rotate(-90 14 ${H / 2})">감응도계수 (FL, 기준=1.0)</text>
      ${circles}
    </svg>
  `;

  document.getElementById("lnk-rows").innerHTML = filtered
    .map(
      (d) => `<tr>
        <td><code>${d.code}</code></td>
        <td>${d.name}</td>
        <td>${d.type_label}</td>
        <td class="num">${d.bl.toFixed(4)}</td>
        <td class="num">${d.fl.toFixed(4)}</td>
        <td class="num">${d.cv_b.toFixed(4)}</td>
        <td class="num">${d.cv_f.toFixed(4)}</td>
        <td class="num">${fmtNum(d.output, 0)}</td>
      </tr>`
    )
    .join("");
}

document.getElementById("lnk-scale").addEventListener("change", initLinkages);
document.getElementById("lnk-filter-type").addEventListener("change", renderLinkagesView);
document.getElementById("lnk-search").addEventListener("input", renderLinkagesView);
document.getElementById("lnk-download").addEventListener("click", () => {
  downloadCSV(
    `IO2023_Linkages_${document.getElementById("lnk-scale").value}.csv`,
    ["코드", "산업명", "유형", "영향력계수(BL)", "감응도계수(FL)", "후방집중도(CV_b)", "전방집중도(CV_f)", "총산출액(백만원)"],
    state.lnkItems.map((d) => [d.code, d.name, d.type_label, d.bl, d.fl, d.cv_b, d.cv_f, d.output])
  );
});

/* ================= 모듈 4: 4대 분류 집계편의 비교 분석 ================= */
function initAggregationSectors() {
  const kw = document.getElementById("agg-sector-search").value.trim().toLowerCase();
  const sectors = state.metas.basic.sectors.filter(
    (s) => !kw || s.code.toLowerCase().includes(kw) || s.name.toLowerCase().includes(kw)
  );
  const sel = document.getElementById("agg-sector");
  sel.innerHTML = sectors.map((s) => `<option value="${s.code}">${s.code} · ${s.name}</option>`).join("");
  if (sectors.some((s) => s.code === "4012")) sel.value = "4012";
}

document.getElementById("agg-sector-search").addEventListener("input", initAggregationSectors);
document.getElementById("agg-preset").addEventListener("change", (e) => {
  document.getElementById("agg-sector-search").value = "";
  initAggregationSectors();
  document.getElementById("agg-sector").value = e.target.value;
});

document.getElementById("agg-run").addEventListener("click", async () => {
  const basicCode = document.getElementById("agg-sector").value;
  const amount = parseFloat(document.getElementById("agg-amount").value);
  if (!basicCode || !(amount > 0)) return;

  const res = await callWorker("compare_aggregation_bias", { basicCode, amount });
  state.aggLastResult = res;
  document.getElementById("agg-results").hidden = false;
  document.getElementById("agg-status").textContent = "4대 분류체계 동시 시뮬레이션 및 집계편의 산출 완료";

  const h = res.hierarchy;
  document.getElementById("agg-hierarchy-card").innerHTML =
    `<strong>분석 대상 계층 경로:</strong> ` +
    `기본부문 <code>${h.basic_code}</code> ${h.basic_name} ⊂ ` +
    `소분류 <code>${h.small_code}</code> ${h.small_name} ⊂ ` +
    `중분류 <code>${h.medium_code}</code> ${h.medium_name} ⊂ ` +
    `대분류 <code>${h.large_code}</code> ${h.large_name}`;

  const base = res.results[0];
  const large = res.results[3];
  const diffSign = large.va_bias_pct >= 0 ? "과대추정" : "과소추정";

  document.getElementById("agg-insight-box").innerHTML =
    `<strong>산업조직론적 집계편의(Aggregation Bias) 진단 결과:</strong><br/>` +
    `기본부문(<code>${base.code} ${base.name}</code>)의 실제 국내 부가가치유발계수는 <strong>${base.mult_va.toFixed(4)}</strong>(국내 포착률 ${base.dom_capture_pct.toFixed(1)}%)이나, ` +
    `이를 통합대분류(<code>${large.code} ${large.name}</code>)로 집계하여 분석하면 <strong>${large.mult_va.toFixed(4)}</strong>로 산출되어 ` +
    `국내 부가가치 창출 효과가 실제보다 <strong>${Math.abs(large.va_bias_pct).toFixed(2)}% ${diffSign}</strong>됩니다 ` +
    `(금액 기준 오차: ${fmtNum(large.amt_va - base.amt_va, 0)} 백만원).`;

  document.getElementById("agg-chart").innerHTML = res.results
    .map(
      (r, idx) => `<div class="agg-scale-card ${idx === 0 ? "base" : ""}">
        <div class="kpi-label">${r.scale_label} · <code>${r.code}</code></div>
        <div style="font-weight:700; margin:2px 0 8px;">${r.name}</div>
        <div>생산유발계수: <strong>${r.mult_prod.toFixed(4)}</strong> (${r.prod_bias_pct >= 0 ? "+" : ""}${r.prod_bias_pct.toFixed(2)}%)</div>
        <div>부가가치계수: <strong>${r.mult_va.toFixed(4)}</strong> (${r.va_bias_pct >= 0 ? "+" : ""}${r.va_bias_pct.toFixed(2)}%)</div>
        <div>수입유발계수: <strong>${r.mult_imp.toFixed(4)}</strong></div>
      </div>`
    )
    .join("");

  document.getElementById("agg-table-body").innerHTML = res.results
    .map(
      (r) => `<tr>
        <td><strong>${r.scale_label}</strong></td>
        <td><code>${r.code}</code></td>
        <td>${r.name}</td>
        <td class="num">${r.mult_prod.toFixed(4)}</td>
        <td class="num">${r.mult_va.toFixed(4)}</td>
        <td class="num">${r.mult_imp.toFixed(4)}</td>
        <td class="num">${r.dom_capture_pct.toFixed(2)}%</td>
        <td class="num">${fmtNum(r.amt_va, 0)}</td>
        <td class="num">${r.va_bias_pct >= 0 ? "+" : ""}${r.va_bias_pct.toFixed(2)}%</td>
      </tr>`
    )
    .join("");
});

document.getElementById("agg-download").addEventListener("click", () => {
  if (!state.aggLastResult) return;
  const r = state.aggLastResult;
  downloadCSV(
    `IO2023_AggregationBias_${r.hierarchy.basic_code}.csv`,
    ["분류체계", "코드", "산업명", "생산유발계수", "부가가치유발계수", "수입유발계수", "국내포착률(%)", "부가가치유발액(백만원)", "부가가치편향오차(%)"],
    r.results.map((x) => [x.scale_label, x.code, x.name, x.mult_prod, x.mult_va, x.mult_imp, x.dom_capture_pct, x.amt_va, x.va_bias_pct])
  );
});
