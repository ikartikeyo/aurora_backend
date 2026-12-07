import youtubedl from 'youtube-dl-exec';

async function test() {
  try {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    console.log('Spawning youtube-dl-exec process via .exec()...');
    
    const subprocess = youtubedl.exec(url, {
      format: 'bestaudio',
      output: '-',
      noCallHome: true,
      noCheckCertificate: true,
    });
    
    console.log('Waiting for stdout data...');
    subprocess.stdout.on('data', (chunk) => {
      console.log('Received audio chunk of size:', chunk.length);
      console.log('SUCCESS! youtube-dl-exec exec() works flawlessly!');
      subprocess.kill();
      process.exit(0);
    });

    subprocess.stderr.on('data', (data) => {
      console.error(`yt-dlp stderr: ${data.toString()}`);
    });

    subprocess.on('error', (err) => {
      console.error('Process error:', err);
      process.exit(1);
    });

    subprocess.on('close', (code) => {
      console.log('Process closed with code:', code);
    });

    setTimeout(() => {
      console.log('Timeout waiting for stream data...');
      subprocess.kill();
      process.exit(1);
    }, 15000);
  } catch (err) {
    console.error('Error:', err);
    process.exit(1);
  }
}

test();
