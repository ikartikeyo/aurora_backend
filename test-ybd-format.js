import { YtdlCore } from '@ybd-project/ytdl-core';

async function test() {
  try {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    console.log('Initializing YtdlCore...');
    const core = new YtdlCore();
    
    console.log('Fetching info for', url);
    const info = await core.getFullInfo(url);
    console.log('Title:', info.videoDetails.title);
    
    console.log('Choosing format...');
    const format = YtdlCore.chooseFormat(info.formats, { filter: 'audioonly', quality: 'highest' });
    console.log('Selected format:', format.mimeType, 'Bitrate:', format.bitrate);
    
    console.log('Streaming...');
    const stream = await core.download(url, { format });
    stream.on('data', (chunk) => {
      console.log('Received chunk size:', chunk.length);
      console.log('SUCCESS! @ybd-project/ytdl-core is fully functional!');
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
