import { describe, expect, it } from 'vitest';
import { createProject, parseProject, resolveCamera, resolvedBaseCamera, serializeProject } from './index';

describe('kamera baloncuğunun varsayılanı', () => {
  it('yeni projede yumuşak köşeli kare ve 1080p\'de yüz okunacak kadar büyük', () => {
    const cam = createProject('Deneme').style.camera;
    expect(cam.shape).toBe('rounded');
    expect(cam.size).toBe(0.33);
    expect(cam.cornerRadius).toBe(0.1);
    const r = resolveCamera(cam, 16 / 9);
    expect(r.aspect).toBe(1);
    expect(r.radius).toBeCloseTo(0.1, 5);
    // 1080p: ~356 px tall, corners ~36 px.
    expect(Math.round(r.size * 1080)).toBe(356);
    expect(Math.round(r.size * 1080 * r.radius)).toBe(36);
  });

  it('hiçbir en-boy oranı kendiliğinden daireye dönmüyor', () => {
    const p = createProject('Deneme');
    for (const v of p.variants) expect(resolvedBaseCamera(p, v).shape, v.name).not.toBe('circle');
  });

  it('köşeli baloncuk 16:9 tuvalin içinde kalıyor', () => {
    const p = createProject('Deneme');
    const v = p.variants.find((x) => x.name === '16:9')!;
    const c = resolveCamera(resolvedBaseCamera(p, v), 16 / 9);
    const h = c.size * v.height;
    const w = h * c.aspect;
    const left = c.position.x * v.width - w / 2;
    const top = c.position.y * v.height - h / 2;
    expect(left).toBeGreaterThan(0);
    expect(top).toBeGreaterThan(0);
    expect(left + w).toBeLessThan(v.width - 24);
    expect(top + h).toBeLessThan(v.height - 24);
  });

  it('daireyle kaydedilmiş eski proje daire olarak açılıyor', () => {
    const p = createProject('Eski');
    p.style.camera = { ...p.style.camera, shape: 'circle', size: 0.27, cornerRadius: 0.22 };
    const back = parseProject(JSON.parse(serializeProject(p)));
    expect(back.style.camera.shape).toBe('circle');
    expect(back.style.camera.size).toBe(0.27);
  });
});
