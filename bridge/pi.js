// Pi maps this import to its embedded SDK only while loading an extension.
import { SessionManager } from "@earendil-works/pi-coding-agent";
import bridge from "./index.js";

export default function mobile(pi) {
  bridge(pi, SessionManager);
}
