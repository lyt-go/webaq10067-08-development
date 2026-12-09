import { initAtlasPage } from './src/capture/atlas-page';

initAtlasPage({
  atlasTitle: '北岭步道图册',
  panel: '#capture-panel',
  openButton: '#open',
  profileContainer: '#profile',
  profileSpecifier: './profile.js',
  loadProfile: () => import('./profile.js'),
});
