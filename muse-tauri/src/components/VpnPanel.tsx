// Fork VPN panel (NordVPN): NordVPN's own SOCKS5 servers, driven like
// a VPN app — pick a city, Connect, and every Muse account in the app
// egresses through that NordVPN exit. Under the hood it reuses the
// fork's per-account proxy machinery (fail-closed: a dead exit stops
// the account, traffic never leaks to the real IP), so no tunnel
// driver, no admin rights, and only this app's traffic is routed.
//
// Credentials are NordVPN *service credentials* (Nord Account →
// NordVPN → Set up NordVPN manually → Service credentials), NOT the
// account login. They are handed to the gateway proxy pool exactly
// like any imported proxy; the panel itself only remembers the
// username and chosen city.
import { useMemo, useState } from "react";
import { Globe, Power, ShieldCheck, ShieldOff } from "lucide-react";
import type { GatewayAccount, UiLanguage } from "@/lib/types";
import { importProxies, setAccountProxy, testProxy } from "@/lib/gateway";

interface NordLocation {
  label: string;
  country: string;
  host: string;
}

// NordVPN SOCKS5 servers (support.nordvpn.com), all port 1080.
const LOCATIONS: NordLocation[] = [
  { label: "United States (auto)", country: "US", host: "us.socks.nordhold.net" },
  { label: "New York", country: "US", host: "new-york.us.socks.nordhold.net" },
  { label: "Los Angeles", country: "US", host: "los-angeles.us.socks.nordhold.net" },
  { label: "Chicago", country: "US", host: "chicago.us.socks.nordhold.net" },
  { label: "Dallas", country: "US", host: "dallas.us.socks.nordhold.net" },
  { label: "Atlanta", country: "US", host: "atlanta.us.socks.nordhold.net" },
  { label: "Phoenix", country: "US", host: "phoenix.us.socks.nordhold.net" },
  { label: "San Francisco", country: "US", host: "san-francisco.us.socks.nordhold.net" },
  { label: "Amsterdam", country: "NL", host: "amsterdam.nl.socks.nordhold.net" },
  { label: "Netherlands (auto)", country: "NL", host: "nl.socks.nordhold.net" },
  { label: "Stockholm", country: "SE", host: "stockholm.se.socks.nordhold.net" },
  { label: "Sweden (auto)", country: "SE", host: "se.socks.nordhold.net" },
];

const STATE_KEY = "muse.nordVpn.v1";

interface VpnState {
  username: string;
  host: string;
  exitIp?: string;
  latencyMs?: number;
}

function loadState(): VpnState {
  try {
    const raw = JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}") as Partial<VpnState>;
    return { username: raw.username ?? "", host: raw.host ?? LOCATIONS[0].host, exitIp: raw.exitIp, latencyMs: raw.latencyMs };
  } catch {
    return { username: "", host: LOCATIONS[0].host };
  }
}

export function VpnPanel(props: {
  lang: UiLanguage;
  accounts: GatewayAccount[];
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  onAccountsChanged: () => void;
}) {
  const id_ = props.lang === "id";
  const [state, setState] = useState<VpnState>(loadState);
  const [password, setPassword] = useState("");
  const [provider, setProvider] = useState<"nord" | "free">("nord");
  const [freeLine, setFreeLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const save = (next: VpnState) => {
    setState(next);
    try { localStorage.setItem(STATE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  // Connected = every account egresses via a NordVPN SOCKS5 host.
  const connectedHost = useMemo(() => {
    if (props.accounts.length === 0) {
      // Connected before any sign-in: pending exit for new accounts.
      try { return localStorage.getItem("muse.nordVpn.connectedHost"); } catch { return null; }
    }
    const hosts = props.accounts.map((a) => a.proxy?.host ?? null);
    return hosts.every((h) => h) && hosts.every((h) => h === hosts[0]) ? hosts[0] : null;
  }, [props.accounts, msg]);
  const connectedLoc = LOCATIONS.find((l) => l.host === connectedHost);
  const selected = LOCATIONS.find((l) => l.host === state.host) ?? LOCATIONS[0];

  const connectWithLine = async (line: string, label: string, host: string) => {
    setBusy(true);
    setMsg(id_ ? `Menghubungkan ke ${label}…` : `Connecting to ${label}…`);
    try {
      const res = await importProxies(props.gatewayBaseUrl, props.gatewayApiKey, line);
      const entry = res.data.find((e) => e.proxy.host === host) ?? res.data[res.data.length - 1];
      if (!entry) throw new Error(id_ ? "Proxy gagal didaftarkan — cek formatnya." : "Could not register the proxy — check the format.");
      const test = await testProxy(props.gatewayBaseUrl, props.gatewayApiKey, entry.id);
      if (!test.ok) {
        throw new Error((id_ ? "Koneksi gagal: " : "Connection failed: ") + (test.error ?? ""));
      }
      for (const a of props.accounts) {
        await setAccountProxy(props.gatewayBaseUrl, props.gatewayApiKey, a.id, entry.id);
      }
      save({ ...state, exitIp: test.exit_ip ?? undefined, latencyMs: test.latency_ms ?? undefined });
      try { localStorage.setItem("muse.nordVpn.connectedHost", entry.proxy.host); } catch { /* ignore */ }
      setPassword("");
      setMsg(
        props.accounts.length === 0
          ? id_
            ? `Terhubung ke ${label} — IP keluar ${test.exit_ip} (${test.latency_ms} ms). Sekarang login akun Muse-mu; akun baru otomatis lewat jalur ini.`
            : `Connected to ${label} — exit IP ${test.exit_ip} (${test.latency_ms} ms). Now sign in; new accounts route via this exit automatically.`
          : id_
            ? `Terhubung ke ${label} — IP keluar ${test.exit_ip} (${test.latency_ms} ms). Semua akun lewat jalur ini.`
            : `Connected to ${label} — exit IP ${test.exit_ip} (${test.latency_ms} ms). All accounts route via this exit.`,
      );
      props.onAccountsChanged();
    } catch (e) {
      setMsg(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    if (provider === "free") {
      const raw = freeLine.trim();
      if (!raw) { setMsg(id_ ? "Tempel proxy gratisnya dulu." : "Paste the free proxy first."); return; }
      // Accept socks5://user:pass@host:port, host:port:user:pass, host:port
      let line = raw; let host = "";
      const m = raw.match(/^(?:socks5|http):\/\/(?:[^@]+@)?([^:\/]+):(\d+)/);
      const m2 = raw.match(/^([^:\s]+):(\d+)(?::([^:\s]+):(.+))?$/);
      if (m) host = m[1];
      else if (m2) { host = m2[1]; line = m2[3] ? `socks5://${encodeURIComponent(m2[3])}:${encodeURIComponent(m2[4])}@${m2[1]}:${m2[2]}` : `socks5://${m2[1]}:${m2[2]}`; }
      else { setMsg(id_ ? "Format tidak dikenali. Pakai socks5://user:pass@host:port atau host:port:user:pass." : "Unrecognized format. Use socks5://user:pass@host:port or host:port:user:pass."); return; }
      await connectWithLine(line, id_ ? "proxy gratis" : "free proxy", host);
      return;
    }
    if (!state.username.trim() || !password) {
      setMsg(id_ ? "Isi service username + password NordVPN dulu." : "Enter your NordVPN service username + password first.");
      return;
    }
    const line = `socks5://${encodeURIComponent(state.username.trim())}:${encodeURIComponent(password)}@${selected.host}:1080`;
    await connectWithLine(line, selected.label, selected.host);
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      for (const a of props.accounts) {
        await setAccountProxy(props.gatewayBaseUrl, props.gatewayApiKey, a.id, null);
      }
      save({ ...state, exitIp: undefined, latencyMs: undefined });
      try { localStorage.removeItem("muse.nordVpn.connectedHost"); } catch { /* ignore */ }
      setMsg(id_ ? "VPN mati — akun kembali ke koneksi langsung." : "VPN off — accounts are back on a direct connection.");
      props.onAccountsChanged();
    } catch (e) {
      setMsg(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-xl flex-col overflow-y-auto px-6 py-6">
      <div className="flex items-center gap-2 text-[15px] font-semibold text-[#F5F5F7]">
        <Globe className="h-5 w-5 text-[#3867F5]" />
        VPN
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-[#A1A1AA]">
        {id_
          ? "Semua akun Muse di aplikasi ini keluar lewat server NordVPN pilihanmu. Aplikasi lain di laptop tidak ikut. Kalau koneksi NordVPN putus, akun berhenti — IP aslimu tidak bocor."
          : "Every Muse account in this app egresses through your chosen NordVPN server. Other apps are untouched. If the NordVPN connection drops, accounts stop — your real IP never leaks."}
      </p>

      <div className={`mt-4 flex items-center gap-3 rounded-xl px-4 py-3 ${connectedHost ? "bg-emerald-500/15" : "bg-[#292A34]"}`}>
        {connectedHost ? <ShieldCheck className="h-6 w-6 text-emerald-400" /> : <ShieldOff className="h-6 w-6 text-[#71717A]" />}
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[#F5F5F7]">
            {connectedHost
              ? `${id_ ? "Terhubung" : "Connected"} — ${connectedLoc?.label ?? connectedHost}`
              : id_ ? "Tidak terhubung" : "Not connected"}
          </div>
          <div className="truncate text-[11px] text-[#A1A1AA]">
            {connectedHost
              ? `${connectedHost}${state.exitIp ? ` · IP ${state.exitIp}` : ""}${state.latencyMs ? ` · ${state.latencyMs} ms` : ""}`
              : id_ ? "Akun memakai koneksi langsung laptop" : "Accounts use the laptop's direct connection"}
          </div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-1.5">
        <button disabled={busy} onClick={() => setProvider("nord")}
          className={`rounded-lg px-3 py-2 text-[12px] font-medium ${provider === "nord" ? "bg-[#3867F5]/25 text-[#8aa8ff]" : "bg-[#292A34] text-[#A1A1AA] hover:text-white"}`}>
          NordVPN
        </button>
        <button disabled={busy} onClick={() => setProvider("free")}
          className={`rounded-lg px-3 py-2 text-[12px] font-medium ${provider === "free" ? "bg-[#3867F5]/25 text-[#8aa8ff]" : "bg-[#292A34] text-[#A1A1AA] hover:text-white"}`}>
          {id_ ? "Gratis (cadangan)" : "Free (backup)"}
        </button>
      </div>
      {provider === "free" ? (
        <>
          <label className="mt-5 text-[12px] font-medium text-[#A1A1AA]">
            {id_ ? "Proxy SOCKS5 gratis" : "Free SOCKS5 proxy"}
          </label>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[#71717A]">
            {id_
              ? "Cadangan kalau NordVPN bermasalah. Daftar gratis di webshare.io (10 proxy, 1 GB/bulan, tanpa kartu), ambil satu proxy Amerika dari dashboard-nya, lalu tempel di sini. Format: socks5://user:pass@host:port atau host:port:user:pass."
              : "Backup if NordVPN fails. Sign up free at webshare.io (10 proxies, 1 GB/month, no card), take one US proxy from its dashboard, and paste it here. Format: socks5://user:pass@host:port or host:port:user:pass."}
          </p>
          <input value={freeLine} disabled={busy}
            onChange={(e) => setFreeLine(e.target.value)}
            placeholder="socks5://user:pass@host:port"
            className="mt-2 rounded-lg bg-[#292A34] px-3 py-2 font-mono text-[12px] text-[#F5F5F7] outline-none placeholder:text-[#71717A]" />
          <p className="mt-2 text-[11px] leading-relaxed text-[#71717A]">
            {id_
              ? "Alternatif gratis lain: aplikasi Windscribe Free / Proton VPN Free di laptop (VPN se-laptop, pilih server Amerika) — aplikasi ini otomatis ikut lewat situ tanpa setting apa pun di sini."
              : "Other free options: the Windscribe Free / Proton VPN Free laptop apps (whole-laptop VPN, pick a US server) — this app then routes through them with no setup here."}
          </p>
        </>
      ) : (
        <>
      <label className="mt-5 text-[12px] font-medium text-[#A1A1AA]">
        {id_ ? "Lokasi" : "Location"}
      </label>
      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
        {LOCATIONS.map((l) => (
          <button key={l.host} disabled={busy}
            onClick={() => save({ ...state, host: l.host })}
            className={`rounded-lg px-3 py-2 text-left text-[12px] ${
              state.host === l.host ? "bg-[#3867F5]/25 text-[#8aa8ff]" : "bg-[#292A34] text-[#A1A1AA] hover:text-white"}`}>
            <span className="mr-1.5 rounded bg-black/30 px-1 text-[10px] font-semibold">{l.country}</span>
            {l.label}
          </button>
        ))}
      </div>

      <label className="mt-5 text-[12px] font-medium text-[#A1A1AA]">
        {id_ ? "Service credentials NordVPN" : "NordVPN service credentials"}
      </label>
      <p className="mt-0.5 text-[11px] leading-relaxed text-[#71717A]">
        {id_
          ? "Bukan login akun biasa. Ambil di Nord Account → NordVPN → Set up NordVPN manually → Service credentials (verifikasi email dulu)."
          : "Not your regular login. Get them at Nord Account → NordVPN → Set up NordVPN manually → Service credentials (email verification first)."}
      </p>
      <input value={state.username} disabled={busy}
        onChange={(e) => save({ ...state, username: e.target.value })}
        placeholder={id_ ? "Service username" : "Service username"}
        className="mt-2 rounded-lg bg-[#292A34] px-3 py-2 text-[13px] text-[#F5F5F7] outline-none placeholder:text-[#71717A]" />
      <input value={password} disabled={busy} type="password"
        onChange={(e) => setPassword(e.target.value)}
        placeholder={id_ ? "Service password" : "Service password"}
        className="mt-2 rounded-lg bg-[#292A34] px-3 py-2 text-[13px] text-[#F5F5F7] outline-none placeholder:text-[#71717A]" />
        </>
      )}

      <div className="mt-5 flex gap-2">
        <button onClick={() => void connect()} disabled={busy}
          className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-[#3867F5] px-4 py-3 text-[14px] font-semibold text-white disabled:opacity-40">
          <Power className="h-4 w-4" />
          {busy ? (id_ ? "Memproses…" : "Working…") : connectedHost ? (id_ ? "Pindah / Hubungkan Ulang" : "Switch / Reconnect") : "Connect"}
        </button>
        {connectedHost && (
          <button onClick={() => void disconnect()} disabled={busy}
            className="rounded-xl bg-[#292A34] px-4 py-3 text-[14px] font-medium text-[#F5F5F7] disabled:opacity-40">
            Disconnect
          </button>
        )}
      </div>

      {msg && <p className="mt-3 text-[12px] leading-relaxed text-[#A1A1AA]">{msg}</p>}
      <p className="mt-4 text-[11px] leading-relaxed text-[#71717A]">
        {id_
          ? "Tips: hubungkan VPN sebelum login akun Muse, dan pakai kota yang sama terus supaya IP akunmu stabil."
          : "Tip: connect the VPN before signing in to Muse accounts, and keep using the same city so your account IP stays stable."}
      </p>
    </div>
  );
}
