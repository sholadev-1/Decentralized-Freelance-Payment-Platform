import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MAX_JOB_TAGS, SKILL_TAGS } from "../lib/tags";

// Hoisted so the vi.mock factories below can reference them.
const h = vi.hoisted(() => ({
  escrow: {
    createAndFund: vi.fn(),
    fundEscrow: vi.fn(),
    getEscrow: vi.fn(),
    isPending: vi.fn(() => false),
    error: null as string | null,
  },
  wallet: {
    publicKey: "GCLIENT" as string | null,
    connect: vi.fn(async () => "GCLIENT"),
    connecting: false,
    signMessage: vi.fn(async () => "sig"),
  },
  api: {
    authenticate: vi.fn(),
    createJob: vi.fn(),
    linkEscrowId: vi.fn(),
    fetchJobByEscrow: vi.fn(async () => null as unknown),
  },
}));

vi.mock("react-router-dom", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("../hooks/wallet-context", () => ({ useWallet: () => h.wallet }));
// Fiat estimates (#76) read an external price feed; no rate in these tests.
vi.mock("../lib/prices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/prices")>()),
  getFiatRates: async () => ({}),
}));
vi.mock("../hooks/useEscrow", () => ({ useEscrow: () => h.escrow }));
// Only the addresses/explorer helpers are used here; skip loading the SDK.
vi.mock("../lib/stellar", () => ({
  CONTRACT_ADDRESSES: { escrow: "CESCROW", dispute: "", reputation: "", usdc: "" },
  explorerTxUrl: (hash: string) => `https://stellar.expert/tx/${hash}`,
}));
vi.mock("../lib/api", () => ({
  authenticate: h.api.authenticate,
  createJob: h.api.createJob,
  linkEscrowId: h.api.linkEscrowId,
  fetchJobByEscrow: h.api.fetchJobByEscrow,
}));

type Page = React.ComponentType;
let PostJob: Page;

/** Re-import the page so `import.meta.env.VITE_*` stubs take effect. */
async function renderWithEnv(env: Record<string, string>): Promise<void> {
  vi.resetModules();
  vi.stubEnv("VITE_USDC_CONTRACT_ID", "");
  vi.stubEnv("VITE_XLM_CONTRACT_ID", "");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  PostJob = (await import("./PostJob")).default;
  render(<PostJob />);
}

beforeEach(() => {
  vi.clearAllMocks();
  // The page persists its draft in localStorage; each test must start blank.
  localStorage.clear();
  h.wallet.publicKey = "GCLIENT";
  h.escrow.isPending.mockReturnValue(false);
  h.escrow.error = null;
  h.escrow.createAndFund.mockReset();
  h.escrow.fundEscrow.mockReset();
  h.escrow.getEscrow.mockReset();
  h.api.authenticate.mockReset();
  h.api.authenticate.mockResolvedValue("AUTH_TOKEN");
  h.api.createJob.mockReset();
  h.api.createJob.mockResolvedValue({ id: "job-1" });
  h.api.linkEscrowId.mockReset();
  h.api.linkEscrowId.mockResolvedValue(undefined);
  h.api.fetchJobByEscrow.mockReset();
  h.api.fetchJobByEscrow.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllEnvs();
  window.history.replaceState({}, "", "/");
});

describe("PostJob asset picker", () => {
  it("disables an asset with no configured SAC and defaults to one that has one", async () => {
    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });

    const select = screen.getByRole("combobox", { name: /Payment asset/i });
    // XLM is configured on this build, so it becomes the default…
    expect((select as HTMLSelectElement).value).toBe("XLM");

    const options = Array.from(select.querySelectorAll("option"));
    const bySymbol = (s: string) =>
      options.find((o) => o.textContent?.startsWith(s)) as HTMLOptionElement;
    // …and USDC is visible but cannot be picked-then-error: it is disabled.
    expect(bySymbol("XLM").disabled).toBe(false);
    expect(bySymbol("USDC").disabled).toBe(true);
    expect(bySymbol("USDC").textContent).toContain("not configured");

    // The configured token is shown and no misconfiguration alert is raised.
    expect(screen.getByText("CXLM")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still blocks and explains when no asset is configured at all", async () => {
    await renderWithEnv({});

    const select = screen.getByRole("combobox", { name: /Payment asset/i }) as HTMLSelectElement;
    expect(select.value).toBe("USDC");
    expect(
      screen.getByText(/No contract configured for USDC/),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /Create & Fund Escrow/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

/** Render the form with milestone amounts filled in and read the Total line. */
async function renderTotal(amounts: string[]): Promise<string> {
  await renderWithEnv({});
  for (let i = 1; i < amounts.length; i++) {
    fireEvent.click(screen.getByRole("button", { name: "Add milestone" }));
  }
  amounts.forEach((amount, i) => {
    fireEvent.change(screen.getByLabelText(new RegExp(`Amount #${i + 1}`)), {
      target: { value: amount },
    });
  });
  return screen.getByText(/^Total:/).textContent ?? "";
}

describe("PostJob skills", () => {
  it("sends the chosen skill tags with the job it creates", async () => {
    h.escrow.createAndFund.mockResolvedValue({ id: 1n, hash: "HASH" });
    h.api.createJob.mockResolvedValue({ id: "job-1" });

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Landing page" } });
    fireEvent.change(screen.getByLabelText(/Description/), {
      target: { value: "A longer description of the work" },
    });
    fireEvent.change(screen.getByLabelText(/Freelancer Stellar address/), {
      target: { value: "GFREELANCER" },
    });
    fireEvent.change(screen.getByLabelText(/Amount #1/), { target: { value: "1.5" } });
    fireEvent.click(screen.getByLabelText(/Web development/));
    fireEvent.click(screen.getByLabelText(/Smart contracts/));

    fireEvent.click(screen.getByRole("button", { name: /Create & Fund Escrow/ }));

    await waitFor(() => expect(h.api.createJob).toHaveBeenCalled());
    expect(h.api.createJob.mock.calls[0][0].tags).toEqual([
      "web-development",
      "smart-contracts",
    ]);
  });

  it("caps the selection at the limit the API enforces", async () => {
    await renderWithEnv({});

    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(SKILL_TAGS.length);

    for (const box of boxes.slice(0, MAX_JOB_TAGS)) fireEvent.click(box);

    expect(screen.getByText(`Skills (${MAX_JOB_TAGS}/${MAX_JOB_TAGS})`)).toBeTruthy();
    // The remaining boxes lock, so the API can never reject the selection.
    expect(boxes[MAX_JOB_TAGS].disabled).toBe(true);
  });

  it("unchecks a tag when it is clicked twice", async () => {
    await renderWithEnv({});

    const box = screen.getByLabelText(/Web development/) as HTMLInputElement;
    fireEvent.click(box);
    expect(box.checked).toBe(true);

    fireEvent.click(box);
    expect(box.checked).toBe(false);
    expect(screen.getByText(`Skills (0/${MAX_JOB_TAGS})`)).toBeTruthy();
  });
});

describe("PostJob freelancer invite link (#80)", () => {
  // A real 56-character account id (the deploy admin in deployments/testnet.json).
  const FREELANCER = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";

  it("pre-fills the freelancer address from an invite link", async () => {
    window.history.replaceState({}, "", `/post?freelancer=${FREELANCER}`);

    await renderWithEnv({});

    const input = screen.getByLabelText(/Freelancer Stellar address/) as HTMLInputElement;
    expect(input.value).toBe(FREELANCER);
    expect(screen.getByText(/pre-filled from an invite link/)).toBeTruthy();
  });

  it("lets the invite link override a stale address in the draft", async () => {
    // A draft from an earlier visit should not beat the deliberate link.
    localStorage.setItem(
      "postjob_draft",
      JSON.stringify({
        title: "",
        description: "",
        freelancer: "GOLDADDRESS",
        assetSymbol: "USDC",
        expiryDays: "30",
        selectedTags: [],
        rows: [{ amount: "" }],
      }),
    );
    window.history.replaceState({}, "", `/post?freelancer=${FREELANCER}`);

    await renderWithEnv({});

    const input = screen.getByLabelText(/Freelancer Stellar address/) as HTMLInputElement;
    expect(input.value).toBe(FREELANCER);
  });

  it("ignores an invalid address in the link and leaves the field empty", async () => {
    window.history.replaceState({}, "", "/post?freelancer=not-an-address");

    await renderWithEnv({});

    const input = screen.getByLabelText(/Freelancer Stellar address/) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(screen.queryByText(/pre-filled from an invite link/)).toBeNull();
  });
});

describe("PostJob total", () => {
  it("shows the exact decimal sum, not a float artefact", async () => {
    const text = await renderTotal(["0.1", "0.1", "0.1"]);
    expect(text).toContain("0.3");
    expect(text).not.toContain("0.30000000000000004");
  });

  it("sums whole and fractional amounts exactly", async () => {
    expect(await renderTotal(["1", "0.5"])).toContain("1.5");
  });

  it("ignores empty amounts while the form is being filled in", async () => {
    expect(await renderTotal(["0.2", ""])).toContain("0.2");
  });
});

describe("PostJob fiat estimates (#363)", () => {
  /** Render with a price feed that knows XLM but not the other assets. */
  async function renderWithRates(env: Record<string, string>): Promise<void> {
    vi.resetModules();
    vi.doMock("../lib/prices", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../lib/prices")>()),
      getFiatRates: async () => ({ XLM: 0.5 }),
    }));
    vi.stubEnv("VITE_USDC_CONTRACT_ID", "");
    vi.stubEnv("VITE_XLM_CONTRACT_ID", "");
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    PostJob = (await import("./PostJob")).default;
    render(<PostJob />);
  }

  afterEach(() => {
    vi.doUnmock("../lib/prices");
  });

  it("shows an estimated fiat value under each milestone amount", async () => {
    await renderWithRates({ VITE_XLM_CONTRACT_ID: "CXLM" });

    fireEvent.change(screen.getByLabelText(/Amount #1/), { target: { value: "10" } });

    await waitFor(() => {
      expect(screen.getAllByText((_, el) => el?.textContent?.includes("5.00") ?? false).length).toBeGreaterThan(0);
    });
  });

  it("shows the total budget in token units and estimated USD, updating live", async () => {
    await renderWithRates({ VITE_XLM_CONTRACT_ID: "CXLM" });

    fireEvent.change(screen.getByLabelText(/Amount #1/), { target: { value: "10" } });

    await waitFor(() => {
      const total = screen.getByText(/^Total:/).textContent ?? "";
      expect(total).toContain("10");
      expect(total).toContain("XLM");
      expect(total).toContain("$5.00");
    });

    // Adding a milestone updates the total live.
    fireEvent.click(screen.getByRole("button", { name: "Add milestone" }));
    fireEvent.change(screen.getByLabelText(/Amount #2/), { target: { value: "10" } });

    await waitFor(() => {
      const total = screen.getByText(/^Total:/).textContent ?? "";
      expect(total).toContain("20");
      expect(total).toContain("$10.00");
    });
  });

  it("hides the estimate for an asset with no rate without breaking the form", async () => {
    // USDC is configured but the mocked feed has no USDC rate.
    await renderWithRates({ VITE_USDC_CONTRACT_ID: "CUSDC" });

    fireEvent.change(screen.getByLabelText(/Amount #1/), { target: { value: "10" } });

    await waitFor(() => {
      expect(screen.getByText(/^Total:/).textContent).toContain("10");
    });
    expect(screen.queryByText(/≈\s*\$/)).toBeNull();
    // The form still submits normally.
    expect(
      (screen.getByRole("button", { name: /Create & Fund Escrow/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});


describe("PostJob milestone deadline validation (Issue #255)", () => {
  it("renders a deadline input for each milestone row", async () => {
    await renderWithEnv({});
    const deadlineInput = screen.getByLabelText(/Target deadline #1/) as HTMLInputElement;
    expect(deadlineInput).toBeTruthy();
    expect(deadlineInput.type).toBe("date");
  });

  it("shows an error when milestone deadline is in the past", async () => {
    await renderWithEnv({});
    const deadlineInput = screen.getByLabelText(/Target deadline #1/) as HTMLInputElement;
    fireEvent.change(deadlineInput, { target: { value: "2020-01-01" } });
    expect(screen.getByText("Milestone deadline must be in the future")).toBeTruthy();
  });

  it("shows an error when milestone deadline is after the job expiry date", async () => {
    await renderWithEnv({});
    // Expiry defaults to 30 days. Set deadline to 60 days from now
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 60);
    const dateStr = futureDate.toISOString().slice(0, 10);

    const deadlineInput = screen.getByLabelText(/Target deadline #1/) as HTMLInputElement;
    fireEvent.change(deadlineInput, { target: { value: dateStr } });
    expect(screen.getByText("Milestone deadline must be earlier than the job expiry date")).toBeTruthy();
  });

  it("passes valid milestone deadline on-chain and off-chain on submit", async () => {
    h.escrow.createAndFund.mockResolvedValueOnce({ id: 10n, hash: "FUNDHASH" });
    h.api.authenticate.mockResolvedValueOnce("AUTH_TOKEN");
    h.api.createJob.mockResolvedValueOnce({ id: "job-10" });
    h.api.linkEscrowId.mockResolvedValueOnce({});

    await renderWithEnv({ VITE_USDC_CONTRACT_ID: "CUSDC" });

    // Fill form
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Test Job" } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: "A description of the job" } });
    fireEvent.change(screen.getByLabelText(/Freelancer Stellar address/), {
      target: { value: "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B" },
    });
    fireEvent.change(screen.getByLabelText(/Amount #1/), { target: { value: "100" } });

    // Set deadline to 10 days in future (within 30-day expiry)
    const validDate = new Date();
    validDate.setDate(validDate.getDate() + 10);
    const validDateStr = validDate.toISOString().slice(0, 10);

    fireEvent.change(screen.getByLabelText(/Target deadline #1/), { target: { value: validDateStr } });
    expect(screen.queryByRole("alert")).toBeNull();

    // Submit form
    fireEvent.click(screen.getByRole("button", { name: /Create & Fund Escrow/ }));

    await waitFor(() => {
      expect(h.escrow.createAndFund).toHaveBeenCalled();
      const calledMilestones = h.escrow.createAndFund.mock.calls[0][2];
      expect(calledMilestones[0].deadline).toBeGreaterThan(0n);
      expect(h.api.createJob).toHaveBeenCalled();
      const createdJobMilestones = h.api.createJob.mock.calls[0][0].milestones;
      expect(createdJobMilestones[0].deadline).toContain(validDateStr);
    });
  });
});

describe("PostJob escrow recovery state machine (#509)", () => {
  const FREELANCER = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";

  async function fillValidForm(): Promise<void> {
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Test Job" } });
    fireEvent.change(screen.getByLabelText(/Description/), {
      target: { value: "A description of the job" },
    });
    fireEvent.change(screen.getByLabelText(/Freelancer Stellar address/), {
      target: { value: FREELANCER },
    });
    fireEvent.change(screen.getByLabelText(/Amount #1/), { target: { value: "100" } });
  }

  function pendingRecord(overrides: Record<string, unknown> = {}) {
    const now = Date.now();
    return {
      version: 1,
      wallet: "GCLIENT",
      createdAt: now,
      expiresAt: now + 86_400_000,
      stage: "funded",
      escrowId: "12",
      createTxHash: "CREATEHASH",
      fundTxHash: "FUNDHASH",
      assetSymbol: "XLM",
      tags: ["web-development"],
      dbJobId: null,
      form: {
        title: "Recovered Job",
        description: "A description of the recovered job",
        freelancer: FREELANCER,
        expirySeconds: Math.floor(now / 1000) + 86_400,
        milestones: [
          {
            description: "Milestone 1",
            amount: "100",
            deadline: new Date(now + 86_400_000).toISOString(),
          },
        ],
      },
      ...overrides,
    };
  }

  it("persists escrow id and form immediately after create when fund fails", async () => {
    h.escrow.createAndFund.mockImplementation(
      async (
        _freelancer: string,
        _token: string,
        _milestones: unknown,
        _expiry: bigint,
        options?: { onCreated?: (p: { id: bigint; createHash: string }) => void },
      ) => {
        options?.onCreated?.({ id: 12n, createHash: "CREATEHASH" });
        // Fund submission failed, so the hook returns undefined.
        return undefined;
      },
    );

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    await fillValidForm();
    fireEvent.click(screen.getByRole("button", { name: /Create & Fund Escrow/ }));

    await waitFor(() => {
      const raw = localStorage.getItem("postjob_pending_escrow");
      expect(raw).toBeTruthy();
      const saved = JSON.parse(raw!) as Record<string, unknown> & { form: { title: string; milestones: Array<{ amount: string }> } };
      expect(saved.stage).toBe("created");
      expect(saved.escrowId).toBe("12");
      expect(saved.createTxHash).toBe("CREATEHASH");
      expect(saved.fundTxHash).toBeNull();
      expect(saved.dbJobId).toBeNull();
      expect(saved.form.title).toBe("Test Job");
      expect(saved.form.milestones[0].amount).toBe("100");
    });
    expect(await screen.findByText(/Incomplete escrow funding detected/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create & Fund Escrow" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("resumes a created escrow by verifying it on-chain, funding it, then linking the real job id", async () => {
    localStorage.setItem(
      "postjob_pending_escrow",
      JSON.stringify(pendingRecord({ stage: "created", escrowId: "12", fundTxHash: null })),
    );
    h.escrow.getEscrow.mockResolvedValue({ status: "Created" });
    h.escrow.fundEscrow.mockResolvedValue({ hash: "FUNDHASH2", result: undefined });
    h.api.createJob.mockResolvedValue({ id: "job-12" });

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    expect(await screen.findByText(/Incomplete escrow funding detected/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Resume Funding & Linking" }));

    await waitFor(() => expect(h.api.linkEscrowId).toHaveBeenCalledWith("job-12", 12, "AUTH_TOKEN"));
    expect(h.escrow.getEscrow).toHaveBeenCalledWith(12n);
    expect(h.escrow.fundEscrow).toHaveBeenCalledWith(12n);
    expect(h.api.createJob).toHaveBeenCalledTimes(1);
    const createArgs = h.api.createJob.mock.calls[0];
    expect(createArgs[0].title).toBe("Recovered Job");
    expect(createArgs[2]).toBe("postjob-create-GCLIENT-12");
    expect(localStorage.getItem("postjob_pending_escrow")).toBeNull();
    expect(await screen.findByText(/Escrow #12 created and funded/i)).toBeTruthy();
  });

  it("skips funding when the escrow already moved past Created", async () => {
    localStorage.setItem(
      "postjob_pending_escrow",
      JSON.stringify(pendingRecord({ stage: "created", escrowId: "12", fundTxHash: null })),
    );
    h.escrow.getEscrow.mockResolvedValue({ status: "Active" });
    h.api.createJob.mockResolvedValue({ id: "job-12" });

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    fireEvent.click(await screen.findByRole("button", { name: "Resume Funding & Linking" }));

    await waitFor(() => expect(h.api.linkEscrowId).toHaveBeenCalledWith("job-12", 12, "AUTH_TOKEN"));
    expect(h.escrow.fundEscrow).not.toHaveBeenCalled();
  });

  it("retries only the link using the stored dbJobId, never the escrow id", async () => {
    localStorage.setItem(
      "postjob_pending_escrow",
      JSON.stringify(pendingRecord({ stage: "funded", dbJobId: "job-99" })),
    );

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    fireEvent.click(await screen.findByRole("button", { name: "Resume Linking" }));

    await waitFor(() => expect(h.api.linkEscrowId).toHaveBeenCalledWith("job-99", 12, "AUTH_TOKEN"));
    expect(h.escrow.getEscrow).not.toHaveBeenCalled();
    expect(h.escrow.fundEscrow).not.toHaveBeenCalled();
    expect(h.api.createJob).not.toHaveBeenCalled();
    expect(localStorage.getItem("postjob_pending_escrow")).toBeNull();
  });

  it("does not retry if the escrow is already linked to a job", async () => {
    localStorage.setItem(
      "postjob_pending_escrow",
      JSON.stringify(pendingRecord({ stage: "funded", dbJobId: null })),
    );
    h.api.fetchJobByEscrow.mockResolvedValue({ id: "job-existing" });

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    fireEvent.click(await screen.findByRole("button", { name: "Resume Linking" }));

    await waitFor(() => expect(h.api.fetchJobByEscrow).toHaveBeenCalledWith(12n));
    expect(h.api.createJob).not.toHaveBeenCalled();
    expect(h.api.linkEscrowId).not.toHaveBeenCalled();
    expect(localStorage.getItem("postjob_pending_escrow")).toBeNull();
  });

  it("keeps the created dbJobId after a failed link so retry does not create a duplicate job", async () => {
    h.escrow.createAndFund.mockResolvedValue({ id: 12n, hash: "FUNDHASH", createHash: "CREATEHASH" });
    h.api.createJob.mockResolvedValue({ id: "job-created" });
    h.api.linkEscrowId.mockRejectedValueOnce(new Error("link temporary failure"));

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });
    await fillValidForm();
    fireEvent.click(screen.getByRole("button", { name: /Create & Fund Escrow/ }));

    await screen.findByText(/job record was not saved/i);
    const saved = JSON.parse(localStorage.getItem("postjob_pending_escrow")!) as Record<string, unknown> & { form: { title: string; milestones: Array<{ amount: string }> } };
    expect(saved.stage).toBe("funded");
    expect(saved.escrowId).toBe("12");
    expect(saved.dbJobId).toBe("job-created");

    h.api.linkEscrowId.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Resume Recovery" }));
    await waitFor(() =>
      expect(h.api.linkEscrowId).toHaveBeenLastCalledWith("job-created", 12, "AUTH_TOKEN"),
    );
    expect(h.api.createJob).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("postjob_pending_escrow")).toBeNull();
  });

  it("hides recovery controls from a different wallet", async () => {
    localStorage.setItem("postjob_pending_escrow", JSON.stringify(pendingRecord({ wallet: "GOTHER" })));
    h.wallet.publicKey = "GCLIENT";

    await renderWithEnv({ VITE_XLM_CONTRACT_ID: "CXLM" });

    expect(screen.queryByText(/Unlinked escrow detected/i)).toBeNull();
  });
});
