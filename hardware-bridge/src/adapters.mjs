import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

function run(executable, args, { timeoutMs = 12_000, stdin = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error("Hardware adapter timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-4096); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
    child.on("error", (error) => finish(reject, error));
    child.on("exit", (code) => {
      if (code === 0) finish(resolve, stdout.trim());
      else finish(reject, new Error(stderr.trim() || `Hardware adapter exited with code ${code}`));
    });
    child.stdin.on("error", (error) => finish(reject, error));
    child.stdin.end(stdin);
  });
}

export async function sendNetworkRaw(buffer, { host, port = 9100, timeoutMs = 8_000 }) {
  if (!host) throw new Error("KIRANA_BRIDGE_PRINTER_HOST is required for network printing");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: Number(port) });
    const timer = setTimeout(() => socket.destroy(new Error("Printer connection timed out")), timeoutMs);
    let submitted = false;
    socket.once("connect", () => {
      submitted = true;
      socket.end(buffer);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      if (submitted) error.deliveryUncertain = true;
      reject(error);
    });
    socket.once("close", (hadError) => { clearTimeout(timer); if (!hadError) resolve(); });
  });
}

export async function sendWindowsRaw(buffer, { printerName }) {
  if (process.platform !== "win32") throw new Error("Windows raw spool printing is available only on Windows");
  if (!printerName) throw new Error("KIRANA_BRIDGE_PRINTER_NAME is required for Windows printing");
  const directory = await mkdtemp(path.join(os.tmpdir(), "kiranaos-print-"));
  const payloadPath = path.join(directory, "receipt.bin");
  const scriptPath = fileURLToPath(new URL("../scripts/windows-raw-print.ps1", import.meta.url));
  try {
    await writeFile(payloadPath, buffer, { mode: 0o600 });
    try {
      await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-PrinterName", printerName, "-PayloadPath", payloadPath]);
    } catch (error) {
      // Once the spooler helper starts, a timeout or nonzero exit can
      // occur after WritePrinter has already accepted some or all bytes.
      if (error.code !== "ENOENT") error.deliveryUncertain = true;
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

export async function readScaleCommand({ executable, args = [] }) {
  if (!executable) throw new Error("Scale adapter is not configured");
  const output = await run(executable, args, { timeoutMs: 4_000 });
  const parsed = JSON.parse(output);
  if (!Number.isFinite(Number(parsed.weight)) || !["g", "kg"].includes(parsed.unit)) throw new Error("Scale adapter returned invalid JSON");
  return { weight: Number(parsed.weight), unit: parsed.unit, ...(typeof parsed.stable === "boolean" ? { stable: parsed.stable } : {}) };
}

export async function writeCustomerDisplayCommand({ executable, args = [], frame }) {
  if (!executable) throw new Error("Customer display adapter is not configured");
  await run(executable, args, { timeoutMs: 4_000, stdin: `${JSON.stringify(frame)}\n` });
}
