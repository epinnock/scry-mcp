/**
 * Hardening of the hub ticket cache (feature web-agent-messaging, review follow-up F1).
 *
 * 1. A cached ticket belongs to the user it was fetched for. If the signed-in user ever differs from the one
 *    the cached ticket was fetched for, the cache is not used and a new ticket is fetched.
 * 2. With no signed-in user at all, nothing is fetched and the call is refused.
 * 3. The hub address in the dashboard's answer must be https: the ticket is a bearer credential and must never
 *    be sent in clear. An http:// (or malformed) address is refused before any hub request.
 */
import { describe, expect, it, vi } from "vitest";
import { AgentMessagingError, HubTicketSource } from "../src/agents/hub-client";
import type { DashboardAgentClient } from "../src/issues/client";

const HUB = "https://hub.example.test";

/** A fake dashboard client whose hubTicket() answers with the given data, and counts how often it was asked. */
function fakeDashboard(answerData: () => Record<string, unknown>) {
  const hubTicket = vi.fn(async () => ({ ok: true as const, status: 200, data: answerData() }));
  const client = { hubTicket } as unknown as DashboardAgentClient;
  return { client, hubTicket };
}

let ticketNumber = 0;
const freshTicket = () => ({ ticket: `tkt-${++ticketNumber}`, hubUrl: HUB, expiresInS: 600 });

describe("hub ticket cache is keyed by the signed-in user", () => {
  it("reuses the ticket for the same user", async () => {
    const { client, hubTicket } = fakeDashboard(freshTicket);
    const source = new HubTicketSource({ dashboard: () => client, owner: () => "user-a" });

    const first = await source.get();
    const second = await source.get();

    expect(second.ticket).toBe(first.ticket);
    expect(hubTicket).toHaveBeenCalledTimes(1);
  });

  it("never hands one user's cached ticket to a different user", async () => {
    let currentUser = "user-a";
    const { client, hubTicket } = fakeDashboard(freshTicket);
    const source = new HubTicketSource({ dashboard: () => client, owner: () => currentUser });

    const forUserA = await source.get();
    currentUser = "user-b";
    const forUserB = await source.get();

    expect(forUserB.ticket).not.toBe(forUserA.ticket);
    expect(hubTicket).toHaveBeenCalledTimes(2);
  });

  it("refuses, and asks the dashboard nothing, when there is no signed-in user", async () => {
    const { client, hubTicket } = fakeDashboard(freshTicket);
    const source = new HubTicketSource({ dashboard: () => client, owner: () => undefined });

    await expect(source.get()).rejects.toBeInstanceOf(AgentMessagingError);
    expect(hubTicket).not.toHaveBeenCalled();
  });
});

describe("hub address must be https", () => {
  it("refuses an http:// hub address so the ticket is never sent in clear", async () => {
    const { client } = fakeDashboard(() => ({ ticket: "tkt-plain", hubUrl: "http://hub.example.test/", expiresInS: 600 }));
    const source = new HubTicketSource({ dashboard: () => client, owner: () => "user-a" });

    await expect(source.get()).rejects.toThrow(/doesn't understand/);
  });

  it("refuses a hub address that is not a URL at all", async () => {
    const { client } = fakeDashboard(() => ({ ticket: "tkt-bad", hubUrl: "https//missing-colon", expiresInS: 600 }));
    const source = new HubTicketSource({ dashboard: () => client, owner: () => "user-a" });

    await expect(source.get()).rejects.toThrow(/doesn't understand/);
  });

  it("accepts an https:// hub address and drops its trailing slashes", async () => {
    const { client } = fakeDashboard(() => ({ ticket: "tkt-ok", hubUrl: `${HUB}//`, expiresInS: 600 }));
    const source = new HubTicketSource({ dashboard: () => client, owner: () => "user-a" });

    const ticket = await source.get();
    expect(ticket.hubUrl).toBe(HUB);
  });
});
