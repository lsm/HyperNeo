import { PhotoThumbnail } from './PhotoLightbox.tsx';

export type MessagePhoto = { src: string; fullSrc?: string; label: string };

export function MessagePhotos({ photos }: { photos: readonly MessagePhoto[] }) {
  const gallery = photos.map(({ src, fullSrc, label }) => ({ src: fullSrc ?? src, label }));
  return (
    <>
      {photos.map(({ src, fullSrc, label }, index) => (
        <PhotoThumbnail
          key={index}
          src={src}
          fullSrc={fullSrc}
          label={label}
          photos={gallery}
          startIndex={index}
        />
      ))}
    </>
  );
}
