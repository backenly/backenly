-- An approval request's card as data (lib/mcp/approval-card.ts): Backenly's
-- sentences, the lines approving applies, text the call carries that Backenly
-- acts on (the description its model writes a function from), and the
-- agent's own words, each apart. The Review Queue used to find them by parsing
-- one string, so an agent's words could pose as Backenly's, or as the lines
-- that run.
--
-- Additive: one nullable column with no default, so no row is rewritten and
-- the release that predates this migration runs unchanged against it. Every
-- existing request stays NULL and is shown from its text, as before. A
-- regional project's row stays NULL too: its region keeps the card with the
-- rest of the request.

-- AlterTable
ALTER TABLE "agent_approval_requests" ADD COLUMN "card" JSONB;
