// Fork group room: one room, several Muse accounts. The user briefs
// the room once; @label targets one member, @all (or no mention)
// targets every member. Each targeted account answers in parallel on
// its own pinned account_id, so its per-account proxy and fail-closed
// behaviour apply exactly as in a normal multichat tab. Replies never
// trigger other accounts on their own — no agent-to-agent chain, so a
// room cannot loop and burn quota unattended. Rooms and transcripts
// persist in localStorage, like open tabs do.
import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Send, Trash2, Users } from "lucide-react";
import type { GatewayAccount, UiLanguage } from "@/lib/types";
import { streamChatCompletion, type ChatTurn } from "@/lib/gateway";

interface RoomMessage {
  id: string;
  role: "user" | "assistant" | "error";
  accountId?: string;
  accountLabel?: string;
  text: string;
  at: number;
  pending?: boolean;
}

interface GroupRoom {
  id: string;
  name: string;
  memberIds: string[];
  messages: RoomMessage[];
}

const STORAGE_KEY = "muse.groupRooms.v1";

function loadRooms(): GroupRoom[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (r): r is GroupRoom =>
        !!r && typeof r === "object" &&
        typeof (r as GroupRoom).id === "string" &&
        Array.isArray((r as GroupRoom).memberIds) &&
        Array.isArray((r as GroupRoom).messages),
    ).map((r) => ({
      ...r,
      // A reply that was mid-stream at shutdown is not still coming.
      messages: r.messages.map((m) => ({ ...m, pending: false })),
    }));
  } catch {
    return [];
  }
}

function slug(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function accountLabel(a: GatewayAccount): string {
  return a.label?.trim() || a.id;
}

export function GroupRoomPanel(props: {
  lang: UiLanguage;
  accounts: GatewayAccount[];
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  model: string;
}) {
  const id_ = props.lang === "id";
  const [rooms, setRooms] = useState<GroupRoom[]>(loadRooms);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(rooms)); } catch { /* ignore */ }
  }, [rooms]);

  const room = rooms.find((r) => r.id === activeRoomId) ?? rooms[0] ?? null;
  const members = useMemo(
    () => (room ? props.accounts.filter((a) => room.memberIds.includes(a.id)) : []),
    [room, props.accounts],
  );

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [room?.messages]);

  const patchRoom = (roomId: string, fn: (r: GroupRoom) => GroupRoom) =>
    setRooms((prev) => prev.map((r) => (r.id === roomId ? fn(r) : r)));

  const createRoom = () => {
    const name = window.prompt(id_ ? "Nama ruang grup:" : "Group room name:", id_ ? "Ruang Grup" : "Group Room");
    if (name === null) return;
    const r: GroupRoom = {
      id: `room-${Date.now().toString(36)}`,
      name: name.trim() || (id_ ? "Ruang Grup" : "Group Room"),
      memberIds: props.accounts.filter((a) => a.enabled !== false).map((a) => a.id),
      messages: [],
    };
    setRooms((prev) => [...prev, r]);
    setActiveRoomId(r.id);
  };

  const deleteRoom = (roomId: string) => {
    if (!window.confirm(id_ ? "Hapus ruang ini beserta riwayatnya?" : "Delete this room and its history?")) return;
    setRooms((prev) => prev.filter((r) => r.id !== roomId));
    if (activeRoomId === roomId) setActiveRoomId(null);
  };

  const toggleMember = (accountId: string) => {
    if (!room) return;
    patchRoom(room.id, (r) => ({
      ...r,
      memberIds: r.memberIds.includes(accountId)
        ? r.memberIds.filter((x) => x !== accountId)
        : [...r.memberIds, accountId],
    }));
  };

  /** @all / no mention = every member; @label-slug = that member only. */
  const targetsFor = (text: string): GatewayAccount[] => {
    const mentions = [...text.matchAll(/@([a-z0-9][a-z0-9-]*)/gi)].map((m) => m[1].toLowerCase());
    if (mentions.length === 0 || mentions.includes("all")) return members;
    const picked = members.filter((a) => mentions.includes(slug(accountLabel(a))));
    return picked.length > 0 ? picked : members;
  };

  const send = () => {
    const text = draft.trim();
    if (!room || !text || members.length === 0) return;
    setDraft("");
    const targets = targetsFor(text);
    const userMsg: RoomMessage = {
      id: `m-${Date.now().toString(36)}-u`, role: "user", text, at: Date.now(),
    };
    const placeholders: RoomMessage[] = targets.map((a) => ({
      id: `m-${Date.now().toString(36)}-${a.id}`,
      role: "assistant", accountId: a.id, accountLabel: accountLabel(a),
      text: "", at: Date.now(), pending: true,
    }));
    const history = room.messages;
    patchRoom(room.id, (r) => ({ ...r, messages: [...r.messages, userMsg, ...placeholders] }));

    for (const [i, acct] of targets.entries()) {
      const msgId = placeholders[i].id;
      setBusy((b) => ({ ...b, [msgId]: true }));
      // Context: the room transcript so far, labelled per speaker, so
      // each account sees the brief and what the others already said.
      const turns: ChatTurn[] = [
        {
          role: "system",
          content:
            `You are "${accountLabel(acct)}", one member of a group room with other Muse accounts. ` +
            `Answer the user's latest message yourself; do not speak for the other members.`,
        },
        ...history.slice(-20).map((m): ChatTurn => ({
          role: m.role === "user" ? "user" : "assistant",
          content: m.role === "user" ? m.text : `[${m.accountLabel ?? "member"}] ${m.text}`,
        })),
        { role: "user", content: text },
      ];
      const finish = (patch: Partial<RoomMessage>) => {
        patchRoom(room.id, (r) => ({
          ...r,
          messages: r.messages.map((m) => (m.id === msgId ? { ...m, ...patch, pending: false } : m)),
        }));
        setBusy((b) => ({ ...b, [msgId]: false }));
      };
      void streamChatCompletion(
        props.gatewayBaseUrl,
        props.gatewayApiKey,
        {
          model: props.model,
          messages: turns,
          conversationId: `${room.id}:${acct.id}`,
          replyLanguage: id_ ? "Bahasa Indonesia" : "English",
          accountId: acct.id,
        },
        {
          onDelta: (full) =>
            patchRoom(room.id, (r) => ({
              ...r,
              messages: r.messages.map((m) => (m.id === msgId ? { ...m, text: full } : m)),
            })),
          onDone: (full) => finish({ text: full || (id_ ? "(balasan kosong)" : "(empty reply)") }),
          onError: (message) => finish({ role: "error", text: message }),
        },
      );
    }
  };

  return (
    <div className="flex h-full min-h-0">
      {/* Room list */}
      <div className="flex w-44 shrink-0 flex-col border-r border-[#343541] bg-[#1D1D26]">
        <div className="flex items-center justify-between px-3 py-2 text-[12px] font-medium text-[#A1A1AA]">
          <span className="flex items-center gap-1.5"><Users className="h-3.5 w-3.5" />{id_ ? "Ruang Grup" : "Group Rooms"}</span>
          <button className="rounded p-1 hover:bg-[#292A34] hover:text-white" onClick={createRoom}
            title={id_ ? "Ruang baru" : "New room"} aria-label={id_ ? "Ruang baru" : "New room"}>
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
          {rooms.map((r) => (
            <div key={r.id}
              className={`group flex cursor-pointer items-center gap-1 rounded-md px-2 py-1.5 text-[12px] ${
                room?.id === r.id ? "bg-[#292A34] text-[#F5F5F7]" : "text-[#A1A1AA] hover:bg-[#23242F]"}`}
              onClick={() => setActiveRoomId(r.id)}>
              <span className="min-w-0 flex-1 truncate">{r.name}</span>
              <span className="shrink-0 text-[10px] text-[#71717A]">{r.memberIds.length}</span>
              <button className="shrink-0 rounded p-0.5 opacity-0 hover:bg-[#343541] group-hover:opacity-100"
                aria-label={id_ ? "Hapus ruang" : "Delete room"}
                onClick={(e) => { e.stopPropagation(); deleteRoom(r.id); }}>
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
          {rooms.length === 0 && (
            <p className="px-2 py-3 text-[12px] leading-relaxed text-[#71717A]">
              {id_ ? "Belum ada ruang. Klik + untuk membuat, lalu pilih akun anggotanya."
                   : "No rooms yet. Click + to create one, then pick its member accounts."}
            </p>
          )}
        </div>
      </div>

      {/* Active room */}
      <div className="flex min-w-0 flex-1 flex-col">
        {room ? (
          <>
            <div className="border-b border-[#343541] px-4 py-2">
              <div className="text-[13px] font-medium text-[#F5F5F7]">{room.name}</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {props.accounts.map((a) => {
                  const on = room.memberIds.includes(a.id);
                  return (
                    <button key={a.id} onClick={() => toggleMember(a.id)}
                      title={on ? (id_ ? "Klik untuk mengeluarkan" : "Click to remove") : (id_ ? "Klik untuk memasukkan" : "Click to add")}
                      className={`rounded-full px-2 py-0.5 text-[11px] ${
                        on ? "bg-[#3867F5]/25 text-[#8aa8ff]" : "bg-[#292A34] text-[#71717A] hover:text-[#A1A1AA]"}`}>
                      @{slug(accountLabel(a))}
                    </button>
                  );
                })}
                {props.accounts.length === 0 && (
                  <span className="text-[11px] text-[#71717A]">
                    {id_ ? "Belum ada akun login." : "No signed-in accounts yet."}
                  </span>
                )}
              </div>
            </div>

            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {room.messages.map((m) => (
                <div key={m.id} className={`mb-3 flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div className={`max-w-[85%] rounded-xl px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap ${
                    m.role === "user" ? "bg-[#3867F5] text-white"
                    : m.role === "error" ? "bg-red-500/15 text-red-300"
                    : "bg-[#292A34] text-[#F5F5F7]"}`}>
                    {m.role !== "user" && (
                      <div className="mb-1 text-[10px] font-semibold tracking-wide text-[#8aa8ff] uppercase">
                        {m.accountLabel}{m.pending ? (id_ ? " · menulis…" : " · typing…") : ""}
                      </div>
                    )}
                    {m.text || (m.pending ? "…" : "")}
                  </div>
                </div>
              ))}
              {room.messages.length === 0 && (
                <p className="py-8 text-center text-[12px] text-[#71717A]">
                  {id_ ? "Kirim brief sekali, semua anggota menjawab paralel. Pakai @label untuk satu akun, @all untuk semua."
                       : "Send one brief and every member answers in parallel. Use @label for one account, @all for everyone."}
                </p>
              )}
            </div>

            <div className="flex items-end gap-2 border-t border-[#343541] px-4 py-3">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
                }}
                rows={2}
                placeholder={members.length === 0
                  ? (id_ ? "Pilih minimal satu akun anggota dulu…" : "Pick at least one member account first…")
                  : (id_ ? "Brief untuk ruang ini… (@all / @label)" : "Brief for this room… (@all / @label)")}
                className="min-h-[40px] flex-1 resize-none rounded-lg bg-[#292A34] px-3 py-2 text-[13px] text-[#F5F5F7] outline-none placeholder:text-[#71717A]"
              />
              <button onClick={send} disabled={!draft.trim() || members.length === 0}
                className="rounded-lg bg-[#3867F5] p-2.5 text-white disabled:opacity-40"
                aria-label={id_ ? "Kirim" : "Send"} title={id_ ? "Kirim" : "Send"}>
                <Send className="h-4 w-4" />
              </button>
            </div>
            {Object.values(busy).some(Boolean) && (
              <div className="px-4 pb-2 text-[11px] text-[#71717A]">
                {id_ ? "Anggota sedang menjawab paralel…" : "Members are answering in parallel…"}
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center px-6 text-center text-[13px] text-[#71717A]">
            {id_ ? "Buat ruang grup untuk membrief beberapa akun Muse sekaligus."
                 : "Create a group room to brief several Muse accounts at once."}
          </div>
        )}
      </div>
    </div>
  );
}
