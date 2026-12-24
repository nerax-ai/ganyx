import { createContext, useContext } from "react";
import type { User } from "@ganyx/contracts";
import type { Api } from "./api";
import { LocalizedError } from "./i18n";

export const SessionContext = createContext<
  { api: Api; user: User } | undefined
>(undefined);
export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new LocalizedError("error.signIn");
  return value;
}
