declare module 'virtual:composer' {
  export function Toolbar(props: {
    sessionModelRef: string | null; modelOptions: {key:string;label:string;provider?:string}[];
    reasoningEffort: string; modelSelectorDisabled: boolean; modelSelectorTitle: string;
    handleSessionModelChange(value:string):void; setReasoningEffort(value:string):void;
    runSummary: string; currentRunStatus: string; refreshModelOptions():void;
  }): React.ReactElement;
  export function Stats(props: {displayTps:number;totalTokens:number;compact:boolean}): React.ReactElement | null;
}
