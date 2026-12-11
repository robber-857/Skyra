import type { ActionFunctionArgs } from "react-router";
import { startAttempt } from "../services/booking.server";
import { registeredBookingRequest, bookingJson } from "../services/booking-proxy.server";
export const loader = () => bookingJson({ code: "METHOD_NOT_ALLOWED" }, 405);
export function action({ request }: ActionFunctionArgs) {
  return registeredBookingRequest(request, startAttempt);
}
