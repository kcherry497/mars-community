// Image files imported by the UI. Metro turns the import into an asset reference
// (a number on iOS, a URL on the web); both are valid `Image` sources.
declare module "*.png" {
  const source: import("react-native").ImageSourcePropType;
  export default source;
}
