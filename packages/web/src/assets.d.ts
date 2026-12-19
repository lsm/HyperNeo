declare module '*.css' {}
declare module '*.svg' {
  const url: string;
  export default url;
}
declare module '*.css?raw' {
  const content: string;
  export default content;
}
declare module '*.css?inline' {
  const content: string;
  export default content;
}
declare module '*.html?raw' {
  const content: string;
  export default content;
}
declare module '*.ts?worker&url' {
  const url: string;
  export default url;
}

declare module '*.js?url' {
  const url: string;
  export default url;
}
declare module '*.tsx?raw' {
  const content: string;
  export default content;
}
declare module '*.ts?raw' {
  const content: string;
  export default content;
}
