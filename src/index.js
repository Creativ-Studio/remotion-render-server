import { Composition, getInputProps, registerRoot, staticFile } from 'remotion';
import MainComposition from './engine/Composition';

export const RemotionRoot = () => {
    const props =  getInputProps()
    const { duration, fps, size } = props
    // console.log('Rendering with duration:', duration, 'fps:', fps, 'size:', size);
    return (
        <>
            <Composition
                id="MyComposition"
                component={MainComposition}
                // component={MyComposition}
                durationInFrames={Math.round((duration / 1000) * fps) || 1}
                width={size.width || 1080}
                height={size.height || 1920}
                fps={30}
                defaultProps={props}
            />
        </>
    );
};

registerRoot(RemotionRoot);