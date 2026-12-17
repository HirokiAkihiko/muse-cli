// Fork: Supabase group room, interoperable with Muse Talk Bridge
// (fnatyx/musetalk-bridge). One shared room document (`museBridge`)
// in the user's own Supabase project: members + messages, read and
// written through PostgREST with the anon key. Anyone holding the
// project URL + anon key can read/write the room — treat the anon
// key like a group password.
import { useCallback, useEffect, useRef, useState } from "react";
import { Database, RefreshCw, Send } from "lucide-react";
import type { UiLanguage } from "@/lib/types";

interface Member { name: string; role?: string; lastSeen?: string }
interface Msg { id: number; from: string; to?: string; kind?: string; room?: string; text: string; ts?: string; cid?: string; deleted?: boolean }
interface Doc { seq: number; members: Member[]; messages: Msg[]; roomName?: string }
interface Cfg { url: string; anon: string; name: string }

const KEY = "muse.supabaseRoom.v1";
function loadCfg(): Cfg {
  try { const r = JSON.parse(localStorage.getItem(KEY) ?? "{}"); return { url: r.url ?? "", anon: r.anon ?? "", name: r.name ?? "" }; }
  catch { return { url: "", anon: "", name: "" }; }
}

export function SupabaseRoomPanel(props: { lang: UiLanguage }) {
  const id_ = props.lang === "id";
  const [cfg, setCfg] = useState<Cfg>(loadCfg);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const saveCfg = (c: Cfg) => { setCfg(c); try { localStorage.setItem(KEY, JSON.stringify(c)); } catch { /* ignore */ } };
  const base = cfg.url.replace(/\/+$/, "");
  const headers = { apikey: cfg.anon, Authorization: `Bearer ${cfg.anon}`, "Content-Type": "application/json" };

  const fetchDoc = useCallback(async (): Promise<Doc | null> => {
    const res = await fetch(`${base}/rest/v1/app_data?key=eq.museBridge&select=value`, { headers });
    if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
    const rows = (await res.json()) as Array<{ value: string }>;
    if (!rows.length) return null;
    const d = JSON.parse(rows[0].value) as Doc;
    d.members ??= []; d.messages ??= []; d.seq ??= 0;
    return d;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, cfg.anon]);

  const writeDoc = async (d: Doc) => {
    const res = await fetch(`${base}/rest/v1/app_data`, {
      method: "POST",
      headers: { ...headers, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify([{ key: "museBridge", value: JSON.stringify(d) }]),
    });
    if (!res.ok) throw new Error(`Supabase HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  };

  const connect = async () => {
    if (!base || !cfg.anon || !cfg.name.trim()) {
      setMsg(id_ ? "Isi URL Supabase, kunci anon, dan namamu dulu." : "Fill in the Supabase URL, anon key, and your name first.");
      return;
    }
    setBusy(true);
    try {
      let d = await fetchDoc();
      if (!d) d = { seq: 0, members: [], messages: [], roomName: "Muse Talk" };
      if (!d.members.some((m) => m.name === cfg.name.trim())) {
        d.members.push({ name: cfg.name.trim(), role: "user", lastSeen: new Date().toISOString() });
        await writeDoc(d);
      }
      setDoc(d);
      setMsg(id_ ? "Terhubung ke ruangan." : "Connected to the room.");
    } catch (e) {
      setMsg(String(e instanceof Error ? e.message : e));
    } finally { setBusy(false); }
  };

  // Poll while connected.
  useEffect(() => {
    if (!doc) return;
    const t = setInterval(() => { void fetchDoc().then((d) => { if (d) setDoc(d); }).catch(() => {}); }, 5000);
    return () => clearInterval(t);
  }, [doc !== null, fetchDoc]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }); }, [doc?.messages.length]);

  const send = async () => {
    const text = draft.trim();
    if (!text || !doc) return;
    setBusy(true);
    try {
      // Refetch + union merge by cid so other writers' messages survive.
      const fresh = (await fetchDoc()) ?? doc;
      const cid = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const nextId = Math.max(fresh.seq, ...fresh.messages.map((m) => m.id), 0) + 1;
      fresh.messages.push({ id: nextId, from: cfg.name.trim(), to: "semua", kind: "chat", room: "umum", text, ts: new Date().toISOString(), cid });
      fresh.seq = nextId;
      const me = fresh.members.find((m) => m.name === cfg.name.trim());
      if (me) me.lastSeen = new Date().toISOString();
      await writeDoc(fresh);
      setDoc(fresh);
      setDraft("");
    } catch (e) {
      setMsg(String(e instanceof Error ? e.message : e));
    } finally { setBusy(false); }
  };

  const inputCls = "mt-2 w-full rounded-lg bg-[#292A34] px-3 py-2 text-[13px] text-[#F5F5F7] outline-none placeholder:text-[#71717A]";

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-2xl flex-col px-6 py-6">
      <div className="flex items-center gap-2 text-[15px] font-semibold text-[#F5F5F7]">
        <Database className="h-5 w-5 text-[#3867F5]" />
        {id_ ? "Ruang Grup Supabase" : "Supabase Group Room"}
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-[#A1A1AA]">
        {id_
          ? "Ruangan bersama di Supabase milikmu sendiri (kompatibel Muse Talk Bridge) — Muse/orang lain bisa ikut satu ruangan. Siapa pun yang pegang URL + kunci anon bisa baca/tulis ruangan ini, perlakukan kunci anon seperti password grup."
          : "A shared room in your own Supabase (Muse Talk Bridge compatible) — other Muses/people can join. Anyone with the URL + anon key can read/write this room; treat the anon key like a group password."}
      </p>

      {!doc ? (
        <div>
          <input value={cfg.url} onChange={(e) => saveCfg({ ...cfg, url: e.target.value })} placeholder="https://xxxx.supabase.co" className={inputCls} />
          <input value={cfg.anon} onChange={(e) => saveCfg({ ...cfg, anon: e.target.value })} placeholder={id_ ? "Kunci anon / publishable" : "Anon / publishable key"} className={inputCls} />
          <input value={cfg.name} onChange={(e) => saveCfg({ ...cfg, name: e.target.value })} placeholder={id_ ? "Namamu di ruangan" : "Your name in the room"} className={inputCls} />
          <button onClick={() => void connect()} disabled={busy}
            className="mt-4 w-full rounded-xl bg-[#3867F5] px-4 py-3 text-[14px] font-semibold text-white disabled:opacity-40">
            {busy ? (id_ ? "Menghubungkan…" : "Connecting…") : id_ ? "Hubungkan" : "Connect"}
          </button>
          <p className="mt-3 text-[11px] leading-relaxed text-[#71717A]">
            {id_
              ? "Belum punya Supabase? Buat proyek gratis di supabase.com, jalankan setup.sql dari repo fnatyx/musetalk-bridge di SQL Editor sekali, lalu salin Project URL + kunci anon dari Project Settings → API."
              : "No Supabase yet? Create a free project at supabase.com, run setup.sql from fnatyx/musetalk-bridge in the SQL Editor once, then copy the Project URL + anon key from Project Settings → API."}
          </p>
        </div>
      ) : (
        <>
          <div className="mt-3 flex items-center gap-2 text-[11px] text-[#A1A1AA]">
            <span className="truncate">
              {doc.roomName ?? "Muse Talk"} · {doc.members.map((m) => m.name).join(", ")}
            </span>
            <button onClick={() => void fetchDoc().then((d) => d && setDoc(d)).catch(() => {})} className="ml-auto shrink-0 rounded-md bg-[#292A34] p-1.5 hover:text-white" title="Refresh">
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button onClick={() => setDoc(null)} className="shrink-0 rounded-md bg-[#292A34] px-2 py-1 hover:text-white">
              {id_ ? "Keluar" : "Leave"}
            </button>
          </div>
          <div ref={scrollRef} className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto rounded-xl bg-[#1D1E27] p-3">
            {doc.messages.filter((m) => m.kind === "chat" || !m.kind).map((m) => (
              <div key={m.cid ?? m.id} className={`max-w-[85%] rounded-xl px-3 py-2 text-[13px] ${m.from === cfg.name.trim() ? "ml-auto bg-[#3867F5]/25" : "bg-[#292A34]"}`}>
                <div className="text-[10px] font-semibold text-[#8aa8ff]">{m.from}</div>
                <div className="whitespace-pre-wrap text-[#F5F5F7]">{m.deleted ? (id_ ? "[pesan ditarik]" : "[message withdrawn]") : m.text}</div>
              </div>
            ))}
            {doc.messages.length === 0 && <p className="text-[12px] text-[#71717A]">{id_ ? "Belum ada pesan." : "No messages yet."}</p>}
          </div>
          <div className="mt-3 flex gap-2">
            <input value={draft} onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void send(); }}
              placeholder={id_ ? "Tulis pesan… (@nama buat menyebut)" : "Write a message… (@name to mention)"}
              className="flex-1 rounded-lg bg-[#292A34] px-3 py-2.5 text-[13px] text-[#F5F5F7] outline-none placeholder:text-[#71717A]" />
            <button onClick={() => void send()} disabled={busy || !draft.trim()}
              className="rounded-lg bg-[#3867F5] px-3.5 text-white disabled:opacity-40">
              <Send className="h-4 w-4" />
            </button>
          </div>
        </>
      )}
      {msg && <p className="mt-3 text-[12px] text-[#A1A1AA]">{msg}</p>}
    </div>
  );
}
