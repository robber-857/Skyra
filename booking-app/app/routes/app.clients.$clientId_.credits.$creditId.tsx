import { randomUUID } from "node:crypto";
import { useState } from "react";
import { DateTime } from "luxon";
import {
  Form,
  Link,
  redirect,
  useActionData,
  useFetcher,
  useLoaderData,
  useNavigation,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { Field, Feedback } from "../components/admin-ui";
import { DomainError, publicError } from "../lib/errors.server";
import { adminClients } from "../services/admin-clients.server";
import {
  cashCreditDetails,
  correctCashCredit,
} from "../services/cash-credit-corrections.server";
import { adminContext } from "../services/context.server";
import { manualCreditOptions } from "../services/manual-credits.server";

export const headers = () => ({ "Cache-Control": "private, no-store" });
export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor } = await adminContext(request);
  const search = new URL(request.url).searchParams;
  const deleting = search.get("mode") === "delete";
  try {
    const payment = await cashCreditDetails(actor, {
      customerId: params.clientId,
      entitlementId: params.creditId,
    });
    const q = search.get("q")?.trim().slice(0, 160);
    const matches =
      q && !deleting && !payment.linked
        ? (await adminClients(actor, { q })).clients
            .filter((c) => c.id !== payment.customerId)
            .map(({ id, name, email }) => ({ id, name, email }))
        : [];
    return {
      payment,
      deleting,
      matches,
      options:
        deleting || payment.linked ? [] : await manualCreditOptions(actor),
      key: randomUUID(),
    };
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND")
      throw redirect(`/app/clients/${params.clientId}?cash=missing`);
    throw error;
  }
}

export async function action({ request, params }: ActionFunctionArgs) {
  const { actor } = await adminContext(request);
  if (request.method !== "POST")
    throw new Response("Method not allowed", { status: 405 });
  const form = await request.formData();
  const deleting = new URL(request.url).searchParams.get("mode") === "delete";
  if (
    form.get("intent") !== (deleting ? "delete" : "edit") ||
    form.get("confirmed") !== (deleting ? "delete" : "edit")
  )
    return { error: "Review the cash payment and confirm this action." };
  try {
    const result = await correctCashCredit(actor, {
      intent: form.get("intent"),
      customerId: params.clientId,
      entitlementId: params.creditId,
      idempotencyKey: form.get("idempotencyKey"),
      correctionReason: form.get("correctionReason"),
      expectedRevision: form.get("expectedRevision"),
      expectedAvailable: form.get("expectedAvailable"),
      expectedReserved: form.get("expectedReserved"),
      expectedUsed: form.get("expectedUsed"),
      ...(!deleting && {
        newCustomerId: form.get("newCustomerId"),
        target: form.get("target"),
        units: form.get("units"),
        amount: form.get("amount"),
        reason: form.get("reason"),
        validityDays: form.get("validityDays"),
      }),
    });
    return redirect(
      `/app/clients/${result.customerId}?cash=${deleting ? "deleted" : "edited"}`,
    );
  } catch (error) {
    return publicError(error);
  }
}

export default function CashCorrection() {
  const data = useLoaderData<typeof loader>();
  return <PaymentForm key={data.key} data={data} />;
}

function PaymentForm({
  data,
}: {
  data: ReturnType<typeof useLoaderData<typeof loader>>;
}) {
  const { payment: p, deleting, options } = data;
  const search = useFetcher<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [target, setTarget] = useState(p.target);
  const [owner, setOwner] = useState(p.customerId);
  const [amount, setAmount] = useState(p.amount);
  const [units, setUnits] = useState(String(p.units));
  const [confirmed, setConfirmed] = useState(false);
  const profile = `/app/clients/${p.customerId}`;
  const matches = search.data?.matches ?? [];
  const recipient = matches.find((m) => m.id === owner) ?? p;
  const selected = options.find((o) => o.value === target);
  const label = selected?.name ?? p.className;
  const intent = deleting ? "delete" : "edit";
  const recorded = DateTime.fromISO(p.recordedAt, {
    zone: p.timezone,
  }).toFormat("d LLL yyyy, h:mm a");
  const available = p.availableUnits + Number(units) - p.units;
  const changingToService =
    p.target.startsWith("PASS_PLAN:") && target.startsWith("SERVICE:");
  return (
    <main className="workspace clients-workspace cash-correction">
      <Link className="client-back" to={profile}>
        ← Client profile
      </Link>
      <header className="page-head">
        <div>
          <p className="page-kicker">Clients · {p.name}</p>
          <h1>{deleting ? "Delete" : "Edit"} cash payment</h1>
        </div>
      </header>
      <section className="panel">
        <h2>
          {p.className} · A${p.amount}
        </h2>
        <p>
          {p.name} {p.email && " · " + p.email}
        </p>
        <p className="muted">
          {recorded} {p.reason && " · " + p.reason}
        </p>
        <p>
          {p.units} purchased · {p.availableUnits} available · {p.reservedUnits}{" "}
          reserved · {p.consumedUnits} used
        </p>
        {p.linked && (
          <div className="feedback" role="status">
            <strong>
              Return linked credits before deleting this payment or changing its
              client or class.
            </strong>
            <p>
              Open the booking and delete the incorrect attendance or cancel the
              reservation with the credit returned. Then reopen this payment.
            </p>
            {p.bookings.map((b) => (
              <p key={b.id}>
                <Link to={`/app/bookings/${b.id}#attendance-correction`}>
                  {b.name} ·{" "}
                  {DateTime.fromISO(b.startsAt, { zone: b.timezone }).toFormat(
                    "d LLL yyyy, h:mm a",
                  )}{" "}
                  · {b.status.toLowerCase().replaceAll("_", " ")}
                </Link>
              </p>
            ))}
          </div>
        )}
        {deleting && p.linked && (
          <Link className="button" to={profile}>
            Back to client
          </Link>
        )}
        {!deleting && !p.linked && (
          <details className="cash-owner-search">
            <summary>Change client</summary>
            <search.Form
              method="get"
              className="actions"
              onSubmit={() => {
                setOwner(p.customerId);
                setConfirmed(false);
              }}
            >
              <Field label="Search by name or email">
                <input name="q" maxLength={160} required />
              </Field>
              <button type="submit" disabled={search.state !== "idle"}>
                Search
              </button>
            </search.Form>
            {search.data && search.state === "idle" && !matches.length && (
              <p role="status">
                No other clients found. Try a different name or email.
              </p>
            )}
          </details>
        )}
        {!(deleting && p.linked) && (
          <Form
            method="post"
            className="booking-action-form"
            onChange={(e) => {
              if ((e.target as HTMLInputElement).name !== "confirmed")
                setConfirmed(false);
            }}
          >
            <input type="hidden" name="intent" value={intent} />
            <input type="hidden" name="idempotencyKey" value={data.key} />
            <input type="hidden" name="expectedRevision" value={p.revision} />
            <input
              type="hidden"
              name="expectedAvailable"
              value={p.availableUnits}
            />
            <input
              type="hidden"
              name="expectedReserved"
              value={p.reservedUnits}
            />
            <input type="hidden" name="expectedUsed" value={p.consumedUnits} />
            {!deleting && (
              <>
                {matches.length > 0 ? (
                  <Field label="Client for this payment">
                    <select
                      name="newCustomerId"
                      value={owner}
                      onChange={(e) => setOwner(e.target.value)}
                    >
                      <option value={p.customerId}>{p.name} (current)</option>
                      {matches.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} · {m.email}
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : (
                  <input
                    type="hidden"
                    name="newCustomerId"
                    value={p.customerId}
                  />
                )}
                {!p.linked ? (
                  <Field label="Class or Pass">
                    <select
                      name="target"
                      value={target}
                      onChange={(e) => setTarget(e.target.value)}
                    >
                      {!options.some((o) => o.value === p.target) && (
                        <option value={p.target}>
                          {p.className} (current)
                        </option>
                      )}
                      {options.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : (
                  <input type="hidden" name="target" value={p.target} />
                )}
                <div className="form-grid">
                  <Field label="Purchased credits">
                    <input
                      name="units"
                      type="number"
                      min="1"
                      max="1000"
                      required
                      value={units}
                      onChange={(e) => setUnits(e.target.value)}
                    />
                  </Field>
                  <Field label="Cash received (AUD)">
                    <input
                      name="amount"
                      type="number"
                      min="0.01"
                      max="100000"
                      step="0.01"
                      required
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                    />
                  </Field>
                </div>
                {changingToService ? (
                  <Field label="Valid for (days from original payment)">
                    <input
                      name="validityDays"
                      type="number"
                      min="1"
                      max="3650"
                      defaultValue={30}
                      required
                    />
                  </Field>
                ) : (
                  <input
                    type="hidden"
                    name="validityDays"
                    value={p.validityDays}
                  />
                )}
                {selected?.validity && target !== p.target ? (
                  <p>Validity: {selected.validity}.</p>
                ) : (
                  !changingToService && (
                    <p className="muted">
                      {p.expiresAt
                        ? "Expiry stays " +
                          DateTime.fromISO(p.expiresAt, {
                            zone: p.timezone,
                          }).toFormat("d LLL yyyy") +
                          ". "
                        : ""}
                      Use Edit credits &amp; expiry on the client profile to
                      adjust a balance or expiry separately.
                    </p>
                  )
                )}
                <Field label="Receipt reference (optional)">
                  <textarea
                    name="reason"
                    rows={2}
                    maxLength={500}
                    defaultValue={p.reason}
                  />
                </Field>
              </>
            )}
            <Field
              label={deleting ? "Reason for deletion" : "Reason for correction"}
            >
              <textarea
                name="correctionReason"
                rows={2}
                maxLength={500}
                required
              />
            </Field>
            <div className="cash-effect">
              {deleting ? (
                <>
                  <strong>
                    Remove A${p.amount} from reports and all {p.availableUnits}{" "}
                    available credits from {p.name}.
                  </strong>
                  <p>This voids the cash entry. No refund will be issued.</p>
                </>
              ) : (
                <>
                  <strong>
                    {recipient.name} · {label} · A${amount} · {available}{" "}
                    available after saving
                  </strong>
                  <p>
                    This updates one payment dated {recorded}. No additional
                    payment is recorded.
                  </p>
                </>
              )}
              <p>The change is logged. No notification will be sent.</p>
            </div>
            <Feedback result={result} />
            <label className="booking-confirm-check">
              <input
                type="checkbox"
                name="confirmed"
                value={intent}
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                required
              />
              {deleting
                ? "I have checked the payment and want to delete it and its credits."
                : "I have checked the client, class, amount and credits."}
            </label>
            <div className="actions">
              <button
                className={deleting ? "danger-text" : "primary"}
                disabled={
                  !confirmed ||
                  busy ||
                  search.state !== "idle" ||
                  (!deleting && available < 0)
                }
              >
                {busy
                  ? "Saving…"
                  : deleting
                    ? "Delete cash payment"
                    : "Save changes"}
              </button>
              <Link to={profile}>Cancel</Link>
            </div>
          </Form>
        )}
      </section>
    </main>
  );
}
