import { YtdlCore } from '@ybd-project/ytdl-core';
const core = new YtdlCore({
  clients: ['webCreator', 'web', 'mweb', 'android', 'ios', 'tv']
});

async function test() {
  try {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    console.log('Downloading...');
    const stream = await core.download(url, {
      filter: 'audioonly',
      quality: 'highestaudio'
    });
    
    stream.on('data', (chunk) => {
      console.log('Received chunk size:', chunk.length);
      console.log('SUCCESS! YBD-Core highestaudio works!');
      process.exit(0);
    });

    stream.on('error', (err) => {
      console.error('Stream error:', err);
      process.exit(1);
    });
  } catch (err) {
    console.error('Error:', err);
    process.exit(1);
  }
}

test();
