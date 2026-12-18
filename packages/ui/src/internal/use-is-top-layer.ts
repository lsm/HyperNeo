import { useState } from 'preact/hooks';
import { stackMachines } from './stack-machine.ts';
import { useIsoMorphicEffect } from './use-iso-morphic-effect.ts';

export function useIsTopLayer(open: boolean, id: string): boolean {
  const stackMachine = stackMachines.get(null);
  const [covered, setCovered] = useState(false);

  useIsoMorphicEffect(() => {
    const isCovered = (state: typeof stackMachine.state) =>
      stackMachine.selectors.inStack(state, id) && !stackMachine.selectors.isTop(state, id);

    setCovered(isCovered(stackMachine.state));
    return stackMachine.subscribe(isCovered, setCovered);
  }, [stackMachine, id]);

  return open && !covered;
}
