// react-dom ships no type declarations and @types/react-dom is not a dependency of this
// app (react-dom is only here for the web export). The tests use this one function.
declare module "react-dom/server" {
  export function renderToStaticMarkup(element: import("react").ReactElement): string;
}
