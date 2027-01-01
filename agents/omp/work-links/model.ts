export type Ticket = { key: string; url?: string };
export type Pins = { ticket?: Ticket; mrs: string[] };
export type Issue = Ticket & {
  title?: string;
  status?: string;
  statusCategory?: "new" | "indeterminate" | "done";
  comment?: string;
  error?: string;
};
export type Merge = {
  url: string;
  title?: string;
  state?: "ready" | "waiting" | "blocked" | "unknown" | "merged" | "closed";
  blockers?: string[];
  pipeline?: string;
  pipelineUrl?: string;
  approvals?: string;
  error?: string;
};
export type Data = { ticket?: Issue; mrs: Merge[]; discoveryError?: string };
export type View = Data & {
  expanded: boolean;
  loading: boolean;
  stale: boolean;
};

export function* displayLinks({ ticket, mrs }: Data) {
  if (ticket) yield ticket;
  for (const mr of mrs) if (mr.state !== "merged") yield mr;
  for (const mr of mrs) if (mr.state === "merged") yield mr;
}

export type Action =
  | { type: "toggle" | "refresh" | "edit" | "draft" | "unpin-ticket" }
  | { type: "unpin-mr"; url: string };
