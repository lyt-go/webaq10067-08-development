import { initAtlasPage } from './src/capture/atlas-page';

initAtlasPage({
  atlasTitle: '南岭步道图册',
  panel: '#capture-panel',
  openButton: '#open',
  profileContainer: '#profile',
  profileSpecifier: './profile2.js',
  loadProfile: () => import('./profile2.js'),
});
