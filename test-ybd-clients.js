import { YtdlCore } from '@ybd-project/ytdl-core';

async function test() {
  try {
    console.log('Initializing YtdlCore with clients list...');
    const core = new YtdlCore({
      clients: ['web', 'mweb', 'android', 'ios', 'tv']
    });
    
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    console.log('Fetching info for', url);
    const info = await core.getFullInfo(url);
    console.log('Title:', info.videoDetails.title);
    
    console.log('Choosing format...');
    const audioFormats = info.formats.filter(f => f.hasAudio && !f.hasVideo && f.url);
    console.log('Audio formats with URLs:', audioFormats.length);
    if (audioFormats.length === 0) {
      throw new Error('No audio formats with deciphered URLs found!');
    }
    
    const format = audioFormats[0];
    console.log('Selected format:', format.mimeType, 'URL exists:', !!format.url);
    
    console.log('Streaming...');
    const stream = await core.download(url, { format });
    stream.on('data', (chunk) => {
      console.log('Received chunk size:', chunk.length);
      console.log('SUCCESS! YBD-Core client-list works!');
      process.exit(0);
    });
  } catch (err) {
    console.error('Error:', err);
    process.exit(1);
  }
}

test();
