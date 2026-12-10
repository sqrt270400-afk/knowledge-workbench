import { createContext, useSyncExternalStore } from "react";
import { useGSAP } from "@gsap/react";
import { gsap } from "gsap";
import { Flip } from "gsap/Flip";

gsap.registerPlugin(useGSAP, Flip);

export { Flip, gsap, useGSAP };
export const MotionPreference = createContext(false);

const reducedMotion = "(prefers-reduced-motion: reduce)";

function subscribeToMotion(listener: () => void) {
  const preference = window.matchMedia(reducedMotion);
  preference.addEventListener("change", listener);
  return () => preference.removeEventListener("change", listener);
}

function systemReducesMotion() {
  return window.matchMedia(reducedMotion).matches;
}

export function useReducedMotion(appPreference: boolean) {
  const systemPreference = useSyncExternalStore(subscribeToMotion, systemReducesMotion, () => false);
  return appPreference || systemPreference;
}
