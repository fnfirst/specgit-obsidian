import { createContext, useContext } from "react";

export const SayContext = createContext<(text: string) => string>((text) => text);

export const useSay = () => useContext(SayContext);
