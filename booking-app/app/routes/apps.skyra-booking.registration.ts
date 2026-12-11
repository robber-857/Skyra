import type { ActionFunctionArgs } from "react-router";
import { bookingJson, bookingRequest } from "../services/booking-proxy.server";
import { registration } from "../services/registration.server";

export const loader = () => bookingJson({ code: "METHOD_NOT_ALLOWED" }, 405);
export const action = ({ request }: ActionFunctionArgs) =>
  bookingRequest(request, registration, 512, false);
