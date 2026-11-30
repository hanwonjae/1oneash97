importScripts("https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js");

let pyodide = null;
let packagesReady = false;
let modelLoaded = false;

const FILE_CANDIDATES = {
  class: [
    "./data/sector_class.xlsx",
    "./data/(표)상품분류.xlsx"
  ],
  basic: [
    "./data/io_2023_basic.xlsx",
    "./data/(표)(2023연장)투입산출표_생산자가격_기본부문.xlsx"
  ],
  small: [
    "./data/io_2023_small.xlsx",
    "./data/(표)(2023연장)투입산출표_생산자가격_통합소분류.xlsx"
  ],
  medium: [
    "./data/io_2023_medium.xlsx",
    "./data/(표)(2023연장)투입산출표_생산자가격_통합중분류.xlsx"
  ],
  large: [
    "./data/io_2023_large.xlsx",
    "./data/(표)(2023연장)투입산출표_생산자가격_통합대분류.xlsx"
  ]
};

async function fetchFirstAvailable(urls) {
  for (const url of urls) {
    const res = await fetch(encodeURI(url));
    if (res.ok) {
      return await res.arrayBuffer();
    }
  }
  throw new Error(`엑셀 파일을 찾을 수 없습니다: ${urls.join(" 또는 ")}`);
}

async function initEngine() {
  if (!pyodide) {
    self.postMessage({ type: "progress", message: "Pyodide WebAssembly 런타임 로딩 중..." });
    pyodide = await loadPyodide();
  }

  if (!packagesReady) {
    self.postMessage({ type: "progress", message: "NumPy 및 패키지 설치기(micropip) 로딩 중..." });
    await pyodide.loadPackage(["numpy", "micropip"]);
    self.postMessage({ type: "progress", message: "엑셀 파서(openpyxl) 설치 중..." });
    await pyodide.runPythonAsync(`
import micropip
await micropip.install("openpyxl")
`);
    packagesReady = true;
  }

  if (!modelLoaded) {
    self.postMessage({ type: "progress", message: "분석 엔진(model.py) 불러오는 중..." });
    const modelResp = await fetch("./model.py", { cache: "no-cache" });
    if (!modelResp.ok) {
      throw new Error(`model.py 파일을 불러오지 못했습니다. (HTTP ${modelResp.status})`);
    }
    const modelCode = await modelResp.text();
    if (!modelCode.includes("def parse_classification_excel")) {
      throw new Error("model.py 파일에 올바른 파이썬 코드가 들어 있지 않습니다. model.py 내용을 다시 확인해 주세요.");
    }
    pyodide.runPython(modelCode);
    modelLoaded = true;
  }
}

self.onmessage = async (event) => {
  const { id, action, payload } = event.data;
  try {
    await initEngine();

    if (action === "load_all") {
      self.postMessage({ type: "progress", message: "1/5 상품분류 계층표(380→165→83→33) 파싱 중..." });
      const clsBuf = await fetchFirstAvailable(FILE_CANDIDATES.class);
      pyodide.globals.set("_buf", pyodide.toPy(new Uint8Array(clsBuf)));
      pyodide.runPython("parse_classification_excel(bytes(_buf))");

      const scales = [
        ["large", "통합대분류 (33)"],
        ["medium", "통합중분류 (83)"],
        ["small", "통합소분류 (165)"],
        ["basic", "기본부문 (380)"]
      ];

      const metas = {};
      for (let i = 0; i < scales.length; i++) {
        const [skey, slabel] = scales[i];
        self.postMessage({
          type: "progress",
          message: `${i + 2}/5 ${slabel} 투입산출표(12개 시트) 파싱 및 역행렬 검증 중...`
        });
        const buf = await fetchFirstAvailable(FILE_CANDIDATES[skey]);
        pyodide.globals.set("_buf", pyodide.toPy(new Uint8Array(buf)));
        pyodide.globals.set("_skey", skey);
        pyodide.globals.set("_slabel", slabel);
        const metaJson = pyodide.runPython("parse_io_excel(_skey, _slabel, bytes(_buf))");
        metas[skey] = JSON.parse(metaJson);
      }

      self.postMessage({ id, ok: true, result: metas });
      return;
    }

    if (action === "get_sheet_rows_meta") {
      pyodide.globals.set("_skey", payload.scaleKey);
      pyodide.globals.set("_sname", payload.sheetName);
      const res = pyodide.runPython("get_sheet_rows_meta(_skey, _sname)");
      self.postMessage({ id, ok: true, result: JSON.parse(res) });
      return;
    }

    if (action === "get_sheet_row_detail") {
      pyodide.globals.set("_skey", payload.scaleKey);
      pyodide.globals.set("_sname", payload.sheetName);
      pyodide.globals.set("_ridx", payload.rowIdx);
      const res = pyodide.runPython("get_sheet_row_detail(_skey, _sname, _ridx)");
      self.postMessage({ id, ok: true, result: JSON.parse(res) });
      return;
    }

    if (action === "run_simulation") {
      pyodide.globals.set("_skey", payload.scaleKey);
      pyodide.globals.set("_mode", payload.mode);
      pyodide.globals.set("_shocks", pyodide.toPy(payload.shocks));
      const res = pyodide.runPython("run_simulation(_skey, _mode, _shocks)");
      self.postMessage({ id, ok: true, result: JSON.parse(res) });
      return;
    }

    if (action === "get_linkages") {
      pyodide.globals.set("_skey", payload.scaleKey);
      const res = pyodide.runPython("get_linkages(_skey)");
      self.postMessage({ id, ok: true, result: JSON.parse(res) });
      return;
    }

    if (action === "compare_aggregation_bias") {
      pyodide.globals.set("_bcode", payload.basicCode);
      pyodide.globals.set("_amt", payload.amount);
      const res = pyodide.runPython("compare_aggregation_bias(_bcode, _amt)");
      self.postMessage({ id, ok: true, result: JSON.parse(res) });
      return;
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err.message || String(err) });
  }
};
