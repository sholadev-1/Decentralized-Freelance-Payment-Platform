/**
 * DisputeEvidence.test.tsx
 *
 * The panel reads this record, so the pieces that matter are: existing notes
 * and files are shown with their author, a party can submit a note, a selected
 * file is read into the data URL the API accepts, and the form disappears once
 * arbitration starts (#78). Wallet and API are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  wallet: {
    publicKey: "GCLIENT" as string | null,
    connect: vi.fn(async () => "GCLIENT"),
    signMessage: vi.fn(async () => "sig"),
  },
  authenticate: vi.fn(async () => "jwt-1"),
  fetchDisputeEvidence: vi.fn(),
  fetchDisputeEvidenceContent: vi.fn(),
  addDisputeEvidence: vi.fn(),
}));

vi.mock("../hooks/wallet-context", () => ({ useWallet: () => h.wallet }));
vi.mock("../lib/api", () => ({
  authenticate: h.authenticate,
  fetchDisputeEvidence: h.fetchDisputeEvidence,
  fetchDisputeEvidenceContent: h.fetchDisputeEvidenceContent,
  addDisputeEvidence: h.addDisputeEvidence,
}));

import DisputeEvidence from "./DisputeEvidence";
import type { DisputeEvidenceApi, DisputeEvidencePage } from "../lib/api";

const LIMITS = { maxItems: 30, maxBytesPerItem: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 };
const USAGE = { items: 0, totalBytes: 0 };

function page(
  evidence: DisputeEvidenceApi[] = [],
  overrides: Partial<DisputeEvidencePage> = {},
): DisputeEvidencePage {
  return {
    evidence,
    pageInfo: { limit: 20, hasMore: false, nextCursor: null },
    limits: LIMITS,
    usage: USAGE,
    ...overrides,
  };
}

function mutation(entry: DisputeEvidenceApi) {
  return {
    evidence: entry,
    usage: { items: 1, totalBytes: entry.fileSize ?? 0 },
    limits: LIMITS,
  };
}

const CLIENT = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";

function evidence(overrides: Partial<DisputeEvidenceApi> = {}): DisputeEvidenceApi {
  return {
    id: "evidence-1",
    disputeId: "dispute-1",
    note: "The signed scope document",
    fileName: null,
    fileUrl: null,
    fileSize: null,
    fileType: null,
    createdAt: "2026-01-02T00:00:00.000Z",
    author: { stellarAddress: CLIENT, displayName: "Client" },
    ...overrides,
  };
}

beforeEach(() => {
  h.wallet.publicKey = CLIENT;
  h.fetchDisputeEvidence.mockReset();
  h.fetchDisputeEvidence.mockResolvedValue(page());
  h.fetchDisputeEvidenceContent.mockReset();
  h.addDisputeEvidence.mockReset();
  URL.createObjectURL = vi.fn(() => "blob:evidence");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => cleanup());

describe("DisputeEvidence", () => {
  it("lists the notes and files already submitted", async () => {
    h.fetchDisputeEvidence.mockResolvedValue([
      evidence(),
      evidence({
        id: "evidence-2",
        note: null,
        fileName: "handoff.pdf",
        fileUrl: "https://example.com/handoff.pdf",
        fileSize: 2048,
        fileType: "application/pdf",
        author: { stellarAddress: CLIENT, displayName: null },
      }),
    ]);

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);

    expect(await screen.findByText("The signed scope document")).toBeTruthy();
    expect(screen.getByText("Client")).toBeTruthy();
    const link = screen.getByRole("link", { name: "handoff.pdf" });
    expect(link.getAttribute("href")).toBe("https://example.com/handoff.pdf");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText(/2 KB/)).toBeTruthy();
    expect(h.fetchDisputeEvidence).toHaveBeenCalledWith("dispute-1", "jwt-1");
  });

  it("does not render unsafe or active attachments as links (#516)", async () => {
    h.fetchDisputeEvidence.mockResolvedValue([
      evidence({
        id: "evidence-html",
        note: null,
        fileName: "evil.html",
        fileUrl: "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
        fileType: "text/html",
      }),
      evidence({
        id: "evidence-svg",
        note: null,
        fileName: "evil.svg",
        fileUrl: "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+",
        fileType: "image/svg+xml",
      }),
      evidence({
        id: "evidence-local",
        note: null,
        fileName: "secret.pdf",
        fileUrl: "http://127.0.0.1/secret.pdf",
        fileType: "application/pdf",
      }),
      evidence({
        id: "evidence-malformed",
        note: null,
        fileName: "bad.pdf",
        fileUrl: "data:application/pdf;base64,not base64!!",
        fileType: "application/pdf",
      }),
    ]);

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    await screen.findByText(/evil\.html/);

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getAllByText(/attachment unavailable/i).length).toBeGreaterThanOrEqual(4);
  });

  it("shows a safe inline allowlisted attachment as a download, not a new tab", async () => {
    h.fetchDisputeEvidence.mockResolvedValue([
      evidence({
        id: "evidence-pdf",
        note: null,
        fileName: "scope.pdf",
        fileUrl: "data:application/pdf;base64,JVBERi0xLjQ=",
        fileType: "application/pdf",
      }),
    ]);

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    const link = await screen.findByRole("link", { name: "scope.pdf" });
    expect(link.getAttribute("download")).toBe("scope.pdf");
    expect(link.getAttribute("target")).toBeNull();
  });

  it("renders hostile note text without creating DOM elements", async () => {
    h.fetchDisputeEvidence.mockResolvedValue([
      evidence({ note: '<img src=x onerror="window.__xss=1">' }),
    ]);

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    expect(await screen.findByText('<img src=x onerror="window.__xss=1">')).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });

  it("rejects a disallowed attachment type before upload", async () => {
    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    await screen.findByText("No evidence submitted yet.");

    const file = new File(["<script>alert(1)</script>"], "payload.html", {
      type: "text/html",
    });
    fireEvent.change(screen.getByLabelText(/Attachment/), {
      target: { files: [file] },
    });

    expect((await screen.findByRole("alert")).textContent).toMatch(/Unsupported attachment type/i);
    expect(
      (screen.getByRole("button", { name: "Submit evidence" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("submits a note as the connected party", async () => {
    h.addDisputeEvidence.mockResolvedValue(mutation(evidence({ note: "Signed brief" })));

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    await screen.findByText("No evidence submitted yet.");

    fireEvent.change(screen.getByLabelText(/^Note/), {
      target: { value: "Signed brief" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit evidence" }));

    await waitFor(() =>
      expect(h.addDisputeEvidence).toHaveBeenCalledWith(
        "dispute-1",
        { note: "Signed brief" },
        "jwt-1",
      ),
    );
    // The new entry is rendered straight from the response.
    expect(screen.getByText("Signed brief")).toBeTruthy();
  });

  it("reads a chosen file into the data URL the API accepts", async () => {
    h.addDisputeEvidence.mockResolvedValue(
      mutation(
        evidence({
          note: null,
          fileName: "proof.txt",
          fileUrl: null,
          hasInlineContent: true,
          checksum: "abc123",
        }),
      ),
    );

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    await screen.findByText("No evidence submitted yet.");

    const file = new File(["hello"], "proof.txt", { type: "text/plain" });
    fireEvent.change(screen.getByLabelText(/Attachment/), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit evidence" }));

    await waitFor(() => expect(h.addDisputeEvidence).toHaveBeenCalled());
    const input = h.addDisputeEvidence.mock.calls[0][1] as {
      fileName: string;
      fileUrl: string;
      fileSize: number;
      fileType: string;
    };
    expect(input.fileName).toBe("proof.txt");
    expect(input.fileUrl.startsWith("data:text/plain")).toBe(true);
    expect(input.fileSize).toBe(5);
    expect(input.fileType).toBe("text/plain");
  });

  it("locks the record once arbitration has started", async () => {
    render(<DisputeEvidence disputeId="dispute-1" status="UNDER_REVIEW" />);

    expect(await screen.findByText(/Evidence is locked/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Submit evidence" })).toBeNull();
  });

  it("asks a visitor without a wallet to connect before loading evidence", async () => {
    h.wallet.publicKey = null;

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);

    expect(
      screen.getByRole("button", { name: "Connect a wallet" }),
    ).toBeTruthy();
    expect(h.fetchDisputeEvidence).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet" }));
    await waitFor(() => expect(h.wallet.connect).toHaveBeenCalled());
  });

  it("loads the next page with the returned cursor", async () => {
    h.fetchDisputeEvidence
      .mockResolvedValueOnce(
        page([evidence()], {
          pageInfo: { limit: 1, hasMore: true, nextCursor: "cursor-2" },
        }),
      )
      .mockResolvedValueOnce(page([evidence({ id: "evidence-2", note: "Second page" })]));

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    await screen.findByText("The signed scope document");
    fireEvent.click(screen.getByRole("button", { name: "Load more evidence" }));

    expect(await screen.findByText("Second page")).toBeTruthy();
    expect(h.fetchDisputeEvidence).toHaveBeenLastCalledWith("dispute-1", "jwt-1", {
      cursor: "cursor-2",
    });
    expect(screen.queryByRole("button", { name: "Load more evidence" })).toBeNull();
  });

  it("fetches inline attachment content lazily and never renders data URLs from metadata", async () => {
    h.fetchDisputeEvidence.mockResolvedValue(
      page([
        evidence({
          id: "inline-1",
          note: null,
          fileName: "secret.txt",
          fileUrl: null,
          hasInlineContent: true,
          fileSize: 5,
        }),
      ]),
    );
    h.fetchDisputeEvidenceContent.mockResolvedValue(new Blob(["hello"], { type: "text/plain" }));

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    const button = await screen.findByRole("button", { name: "Load secret.txt" });
    expect(screen.queryByRole("link", { name: "secret.txt" })).toBeNull();
    expect(h.fetchDisputeEvidenceContent).not.toHaveBeenCalled();

    fireEvent.click(button);
    const link = await screen.findByRole("link", { name: "secret.txt" });
    expect(link.getAttribute("href")).toBe("blob:evidence");
    expect(h.fetchDisputeEvidenceContent).toHaveBeenCalledWith(
      "dispute-1",
      "inline-1",
      "jwt-1",
    );
  });

  it("shows a load error instead of an empty state", async () => {
    h.fetchDisputeEvidence.mockRejectedValue(new Error("API down"));

    render(<DisputeEvidence disputeId="dispute-1" status="RAISED" />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("API down")).toBeTruthy();
  });
});
