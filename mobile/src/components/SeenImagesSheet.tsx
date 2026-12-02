// "Seen by AI" on the phone: every image the model was shown in this session (Read of
// an image, MCP screenshots), oldest first like the desktop's panel. Tapping one opens
// the full-screen preview, which zooms and can copy or save the picture.
import React, { useCallback, useEffect, useState } from 'react';
import { FlatList, Image, Modal, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import type { Connection } from '../api/connection';
import { EmptyState, ErrorState, LoadingState } from './ui';
import { errorText } from './ErrorDialog';
import { previewKindFor } from '../lib/file-ops';
import { color, inset, radius, space, MODAL_TOP_SHIFT } from '../theme';

export type SeenImage = { index: number; label: string; tool: string; at: number; mimeType: string; bytes: number };

const COLUMNS = 3;
const GAP = space.sm;
// Thumbnails are the full image (the desktop keeps no smaller copy), so remember the
// few recently drawn ones instead of refetching on every scroll.
const MAX_CACHED = 24;
const thumbnails = new Map<string, string>();

export async function listSeenImages(conn: Connection, id: string): Promise<SeenImage[]> {
  const r = await conn.req<{ ok: boolean; images?: SeenImage[] }>('session-seen-images', id);
  return r?.images ?? [];
}

// A name the preview can route by extension: a label like "playwright · screenshot"
// has none, so it borrows one from the image's MIME type.
export function seenImageName(image: SeenImage): string {
  if (previewKindFor(image.label)) return image.label;
  const ext = image.mimeType.split('/')[1]?.replace('jpeg', 'jpg').replace(/\+.*/, '') || 'png';
  return `${image.label.replace(/[^\w.-]+/g, '_')}-${image.index}.${ext}`;
}

function Thumb({ conn, sessionId, image, size, onPress }: {
  conn: Connection; sessionId: string; image: SeenImage; size: number; onPress: () => void;
}) {
  const key = `${sessionId}:${image.index}`;
  const [uri, setUri] = useState<string | null>(thumbnails.get(key) ?? null);
  useEffect(() => {
    if (uri) return;
    let live = true;
    conn.req<{ ok: boolean; base64?: string; mimeType?: string }>('session-seen-image', { id: sessionId, index: image.index })
      .then((r) => {
        if (!live || !r?.ok || !r.base64) return;
        const dataUri = `data:${r.mimeType || 'image/png'};base64,${r.base64}`;
        thumbnails.set(key, dataUri);
        if (thumbnails.size > MAX_CACHED) thumbnails.delete(thumbnails.keys().next().value as string);
        setUri(dataUri);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [conn, sessionId, image.index, key, uri]);

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.tile, { width: size }, pressed && styles.pressed]}
      accessibilityRole="imagebutton"
      accessibilityLabel={`Open ${image.label}`}
    >
      <View style={[styles.thumb, { width: size, height: size }]}>
        {uri ? <Image source={{ uri }} style={styles.thumbImage} resizeMode="cover" /> : (
          <Ionicons name="image-outline" size={22} color={color.faint} />
        )}
      </View>
      <Text style={styles.label} numberOfLines={1}>{image.label}</Text>
      <Text style={styles.time}>{new Date(image.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Text>
    </Pressable>
  );
}

export default function SeenImagesSheet({ visible, conn, sessionId, onClose, onOpen }: {
  visible: boolean;
  conn: Connection | null;
  sessionId: string;
  onClose: () => void;
  onOpen: (image: SeenImage) => void;
}) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [images, setImages] = useState<SeenImage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const size = Math.floor((width - space.lg * 2 - GAP * (COLUMNS - 1)) / COLUMNS);

  const load = useCallback(async () => {
    if (!conn) return;
    setError(null);
    try {
      setImages(await listSeenImages(conn, sessionId));
    } catch (e) {
      setError(errorText(e) || 'The desktop did not answer.');
    }
  }, [conn, sessionId]);

  // Fresh on every open: the session may have been shown more since the last look.
  useEffect(() => { if (visible) load(); }, [visible, load]);

  return (
    <Modal visible={visible} animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <View style={[styles.sheet, { paddingTop: Math.max(insets.top, inset.minTop) + MODAL_TOP_SHIFT }]}>
        <View style={styles.bar}>
          <View style={styles.barTitle}>
            <Text style={styles.title}>Seen by AI</Text>
            <Text style={styles.subtitle}>Images the model was shown in this session</Text>
          </View>
          <Pressable onPress={onClose} hitSlop={10} style={styles.close} accessibilityRole="button" accessibilityLabel="Close">
            <Ionicons name="close" size={20} color={color.text} />
          </Pressable>
        </View>
        {error ? (
          <ErrorState title="Couldn't load the images" message={error} onRetry={load} />
        ) : images === null || !conn ? (
          <LoadingState label="Loading images…" />
        ) : images.length === 0 ? (
          <EmptyState icon="images-outline" title="Nothing seen yet" message="Screenshots and image files the model looks at show up here." />
        ) : (
          <FlatList
            data={images}
            keyExtractor={(image) => String(image.index)}
            numColumns={COLUMNS}
            columnWrapperStyle={{ gap: GAP }}
            contentContainerStyle={[styles.grid, { paddingBottom: insets.bottom + space.lg }]}
            renderItem={({ item }) => (
              <Thumb conn={conn} sessionId={sessionId} image={item} size={size} onPress={() => onOpen(item)} />
            )}
          />
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, backgroundColor: color.bg },
  bar: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, paddingBottom: space.sm, gap: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.border,
  },
  barTitle: { flex: 1 },
  title: { color: color.text, fontSize: 16, fontWeight: '600' },
  subtitle: { color: color.faint, fontSize: 11 },
  close: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md },
  grid: { padding: space.lg, gap: GAP },
  tile: { gap: 2 },
  pressed: { opacity: 0.7 },
  thumb: {
    borderRadius: radius.md, overflow: 'hidden', alignItems: 'center', justifyContent: 'center',
    backgroundColor: color.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border,
  },
  thumbImage: { width: '100%', height: '100%' },
  label: { color: color.muted, fontSize: 11 },
  time: { color: color.faint, fontSize: 10 },
});
