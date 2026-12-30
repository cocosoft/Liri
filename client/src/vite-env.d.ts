/// <reference types="vite/client" />

/** 自定义环境变量类型声明 */
interface ImportMetaEnv {
  readonly VITE_FEATURE_WORK_MODULE?: string;
  readonly VITE_DROP_OFFICE?: string;
  readonly VITE_DROP_MEDIA?: string;
}
